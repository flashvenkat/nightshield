import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { appendExecutionEvent, readExecutionLog } from '../src/execution-report.js';
import { runSandboxAuditSchedule } from '../src/sandbox-audit-schedule.js';
import { createHash } from 'node:crypto';
import { createSandboxAuditReport, renderSandboxAuditDashboard, renderSandboxAuditHandover } from '../src/sandbox-audit-report.js';

it('resumes a real killed scheduler process without replaying a completed Omega cycle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nightshield-schedule-crash-'));
  await writeFile(join(dir, 'events.jsonl'), '');
  const args = [resolve('node_modules/vite-node/vite-node.mjs'), resolve('test/fixtures/sandbox-audit-schedule-child.ts'), dir];
  const first = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let second: ReturnType<typeof spawn> | undefined;
  let passed = false;
  try {
    let observed = false;
    for (let i = 0; i < 200; i++) {
      try { observed = (await readExecutionLog(join(dir, 'events.jsonl'))).filter(event => event.type === 'run_completed').length === 1; } catch { /* concurrent test observation */ }
      if (observed || first.exitCode !== null) break;
      await new Promise(resolveReady => setTimeout(resolveReady, 25));
    }
    expect(observed).toBe(true);
    const exited = once(first, 'exit');
    expect(first.kill('SIGKILL')).toBe(true);
    expect((await exited)[1]).toBe('SIGKILL');
    second = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    second.stdout!.on('data', chunk => { output += String(chunk); });
    const [code] = await once(second, 'exit');
    expect(code).toBe(0);
    expect(JSON.parse(output)).toEqual({ stopReason: 'cycle-limit', completed: 2 });
    const events = await readExecutionLog(join(dir, 'events.jsonl'));
    expect(events).toHaveLength(11);
    expect(events.filter(event => event.type === 'recovery_observed')).toHaveLength(1);
    expect(new Set(events.filter(event => event.type === 'run_completed').map(event => event.operationId)).size).toBe(2);
    expect(await createSandboxAuditReport(dir)).toMatchObject({ completedAudits: 2, unresolvedAudits: 0, recoveriesRecorded: 1, latestIssueCount: 0 });
    expect(await renderSandboxAuditHandover(dir)).toContain('Latest completed issue discovery count: 0');
    expect(await renderSandboxAuditDashboard(dir)).toContain('Recovery observations recorded: 1');
    passed = true;
  } finally {
    if (first.exitCode === null && first.signalCode === null) first.kill('SIGKILL');
    if (second && second.exitCode === null && second.signalCode === null) second.kill('SIGKILL');
    if (passed) await rm(dir, { recursive: true, force: true });
    else console.error(`Scheduler test evidence retained for reconciliation: ${dir}`);
  }
}, 15_000);

it('refuses an interrupted claim and does not start another audit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nightshield-schedule-partial-'));
  try {
    const now = Date.now();
    const runId = 'partial';
    const operationId = createHash('sha256').update(JSON.stringify(['sandbox-audit-schedule-v1', runId, 1])).digest('hex');
    await writeFile(join(dir, 'events.jsonl'), '');
    await writeFile(join(dir, 'audit-window.json'), JSON.stringify({ version: 1, runId, startedAt: now, durationMs: 10_000, intervalMs: 1, maxCycles: 2 }));
    const event = { version: 1 as const, operationId, timestamp: new Date(now).toISOString() };
    await appendExecutionEvent(join(dir, 'events.jsonl'), { ...event, type: 'run_started' });
    await appendExecutionEvent(join(dir, 'events.jsonl'), { ...event, type: 'cycle_claimed', cycle: 1 });
    await expect(runSandboxAuditSchedule({ directory: dir, runId, durationMs: 10_000, intervalMs: 1, maxCycles: 2 })).rejects.toThrow('reconciliation required');
    expect(await readExecutionLog(join(dir, 'events.jsonl'))).toHaveLength(2);
    expect(await createSandboxAuditReport(dir)).toMatchObject({ completedAudits: 0, unresolvedAudits: 1, recoveriesRecorded: 0 });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('uses the same-boot deadline and rejects a different boot or legacy window', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nightshield-schedule-boot-'));
  try {
    await writeFile(join(dir, 'events.jsonl'), '');
    const id = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    const uptime = Math.floor(Number((await readFile('/proc/uptime', 'utf8')).split(' ')[0]) * 1000);
    expect(uptime).toBeGreaterThan(1_000);
    const manifest = { version: 2, runId: 'boot-test', startedAt: Date.now() - 10, durationMs: 100,
      intervalMs: 1, maxCycles: 1, bootId: id, bootStartedMs: uptime - 1_000 };
    const options = { directory: dir, runId: manifest.runId, durationMs: 100, intervalMs: 1, maxCycles: 1, clockPolicy: 'boot' as const };
    await writeFile(join(dir, 'audit-window.json'), JSON.stringify(manifest));
    expect(await runSandboxAuditSchedule(options)).toEqual({ stopReason: 'deadline', completed: 0 });
    expect(await createSandboxAuditReport(dir)).toMatchObject({ runId: 'boot-test', completedAudits: 0 });
    await writeFile(join(dir, 'audit-window.json'), JSON.stringify({ ...manifest, bootId: '00000000-0000-0000-0000-000000000000' }));
    await expect(runSandboxAuditSchedule(options)).rejects.toThrow('reconciliation required');
    const { bootId: _bootId, bootStartedMs: _bootStartedMs, ...legacy } = manifest;
    await writeFile(join(dir, 'audit-window.json'), JSON.stringify({ ...legacy, version: 1 }));
    await expect(runSandboxAuditSchedule(options)).rejects.toThrow('reconciliation required');
    expect(await readExecutionLog(join(dir, 'events.jsonl'))).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('rechecks the deadline after writing a recovery observation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nightshield-schedule-deadline-'));
  const now = Date.now();
  const runId = 'deadline';
  const operationId = createHash('sha256').update(JSON.stringify(['sandbox-audit-schedule-v1', runId, 1])).digest('hex');
  try {
    const logPath = join(dir, 'events.jsonl');
    await writeFile(logPath, '');
    await writeFile(join(dir, 'audit-window.json'), JSON.stringify({ version: 1, runId, startedAt: now, durationMs: 100, intervalMs: 1, maxCycles: 2 }));
    const base = { version: 1 as const, operationId, timestamp: new Date(now).toISOString() };
    await appendExecutionEvent(logPath, { ...base, type: 'run_started' });
    await appendExecutionEvent(logPath, { ...base, type: 'cycle_claimed', cycle: 1 });
    await appendExecutionEvent(logPath, { ...base, type: 'cycle_completed', cycle: 1 });
    await appendExecutionEvent(logPath, { ...base, type: 'run_completed' });
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(now + 50).mockReturnValue(now + 100);
    try {
      expect(await runSandboxAuditSchedule({ directory: dir, runId, durationMs: 100, intervalMs: 1, maxCycles: 2 })).toEqual({ stopReason: 'deadline', completed: 1 });
    } finally { clock.mockRestore(); }
    expect((await readExecutionLog(logPath)).map(event => event.type)).toEqual(['run_started', 'cycle_claimed', 'cycle_completed', 'run_completed', 'recovery_observed']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('propagates a stop request into an in-flight audit and preserves ambiguity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nightshield-schedule-abort-'));
  const controller = new AbortController();
  let started!: () => void;
  const ready = new Promise<void>(resolveReady => { started = resolveReady; });
  let transportSignal: AbortSignal | undefined;
  vi.stubGlobal('fetch', (_url: string | URL | Request, init?: RequestInit) => {
    transportSignal = init?.signal ?? undefined;
    started();
    return new Promise<Response>(() => {});
  });
  try {
    await writeFile(join(dir, 'events.jsonl'), '');
    const pending = runSandboxAuditSchedule({ directory: dir, runId: 'abort', durationMs: 10_000, intervalMs: 1, maxCycles: 2, signal: controller.signal });
    await ready;
    controller.abort();
    await expect(pending).rejects.toThrow('reconciliation required');
    expect(transportSignal?.aborted).toBe(true);
    expect((await readExecutionLog(join(dir, 'events.jsonl'))).at(-1)?.type).toBe('reconciliation_required');
  } finally {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});
