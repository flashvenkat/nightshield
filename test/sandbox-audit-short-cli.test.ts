import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { appendExecutionEvent, readExecutionLog } from '../src/execution-report.js';

it('enforces one OS-locked controller and handles termination while waiting', async () => {
  await mkdir(resolve('.omega'), { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(resolve('.omega/sandbox-short-'));
  const path = join(dir, 'events.jsonl');
  const now = Date.now();
  const runId = basename(dir);
  const operationId = createHash('sha256').update(JSON.stringify(['sandbox-audit-schedule-v1', runId, 1])).digest('hex');
  await writeFile(path, '', { mode: 0o600 });
  await writeFile(join(dir, 'audit-window.json'), JSON.stringify({ version: 1, runId, startedAt: now, durationMs: 30_000, intervalMs: 20_000, maxCycles: 2 }), { mode: 0o600 });
  const base = { version: 1 as const, operationId, timestamp: new Date(now).toISOString() };
  await appendExecutionEvent(path, { ...base, type: 'run_started' });
  await appendExecutionEvent(path, { ...base, type: 'cycle_claimed', cycle: 1 });
  await appendExecutionEvent(path, { ...base, type: 'cycle_completed', cycle: 1 });
  await appendExecutionEvent(path, { ...base, type: 'run_completed' });
  const args = [resolve('node_modules/vite-node/vite-node.mjs'), resolve('src/sandbox-audit-short-cli.ts'), '--resume', dir];
  const first = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let second: ReturnType<typeof spawn> | undefined;
  let output = ''; let diagnostic = ''; let passed = false;
  first.stdout!.on('data', chunk => { output += String(chunk); });
  first.stderr!.on('data', chunk => { diagnostic += String(chunk); });
  try {
    // The worker emits this only after flock has acquired the lock and the
    // scheduler has entered its wait; avoid racing repeated lock probes.
    for (let i = 0; i < 600 && !diagnostic.includes('Read-only scheduler waiting'); i++) {
      if (first.exitCode !== null || first.signalCode !== null) break;
      await new Promise(resolveReady => setTimeout(resolveReady, 20));
    }
    expect(diagnostic).toContain('Read-only scheduler waiting');
    second = spawn(process.execPath, args, { stdio: 'ignore' });
    const [code] = await once(second, 'exit');
    expect(code).toBe(75);
    const exited = once(first, 'exit');
    expect(first.kill('SIGTERM')).toBe(true);
    expect((await exited)[0]).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ stopReason: 'aborted', completed: 1 });
    expect(await readExecutionLog(path)).toHaveLength(4);
    expect(spawnSync('/usr/bin/flock', ['-n', join(dir, 'scheduler.lock'), '/usr/bin/true']).status).toBe(0);
    passed = true;
  } finally {
    if (first.exitCode === null && first.signalCode === null) first.kill('SIGKILL');
    if (second && second.exitCode === null && second.signalCode === null) second.kill('SIGKILL');
    if (passed) await rm(dir, { recursive: true, force: true });
    else console.error(`Short-run test evidence retained: ${dir}`);
  }
}, 30_000);

it('accepts only the matching six-hour profile and does not run an expired window', async () => {
  await mkdir(resolve('.omega'), { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(resolve('.omega/sandbox-long-'));
  let passed = false;
  try {
    await writeFile(join(dir, 'events.jsonl'), '', { flag: 'wx', mode: 0o600 });
    const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    const bootStartedMs = Math.floor(Number((await readFile('/proc/uptime', 'utf8')).split(' ')[0]) * 1000);
    await writeFile(join(dir, 'audit-window.json'), JSON.stringify({ version: 2, runId: basename(dir), startedAt: Date.now() - 6 * 60 * 60 * 1000 - 5_000,
      durationMs: 6 * 60 * 60 * 1000, intervalMs: 15 * 60 * 1000, maxCycles: 25, bootId, bootStartedMs }), { flag: 'wx', mode: 0o600 });
    const args = [resolve('node_modules/vite-node/vite-node.mjs'), resolve('src/sandbox-audit-short-cli.ts'), '--resume', dir];
    const run = promisify(execFile);
    await expect(run(process.execPath, args, { timeout: 10_000 })).rejects.toMatchObject({ code: 1 });
    const result = await run(process.execPath, [...args, '--six-hour'], { timeout: 10_000 });
    expect(JSON.parse(result.stdout)).toMatchObject({ stopReason: 'deadline', completed: 0 });
    expect(await readExecutionLog(join(dir, 'events.jsonl'))).toEqual([]);
    passed = true;
  } finally {
    if (passed) await rm(dir, { recursive: true, force: true });
    else console.error(`Expired-window test evidence retained: ${dir}`);
  }
}, 30_000);
