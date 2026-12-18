import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { readExecutionLog } from '../src/execution-report.js';
import { runSandboxReadonlyAudit } from '../src/sandbox-readonly-audit.js';

it('runs one actual Omega audit cycle, checkpoints it, and fences replay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nightshield-sandbox-audit-'));
  const url = 'https://sonarcloud.io/api/project_analyses/search?project=flashvenkat_nightshield-sandbox&branch=main&ps=100';
  const page = { paging: { pageIndex: 1, pageSize: 100, total: 1 }, analyses: [{ key: 'synthetic', date: '2026-12-17T18:20:00+0000', revision: 'b18404e90319f579c76bfff74a158b462218623b' }] };
  const fetcher = vi.fn(async (request: string | URL | Request) => {
    const requested = String(request);
    const payload = requested.includes('/api/issues/search?')
      ? { paging: { pageIndex: 1, pageSize: 100, total: 2 }, issues: [
        { key: 'issue-low', rule: 'typescript:S1', component: 'flashvenkat_nightshield-sandbox:src/a.ts', message: 'UNTRUSTED ISSUE TEXT', severity: 'MINOR' },
        { key: 'issue-high', rule: 'typescript:S2', component: 'flashvenkat_nightshield-sandbox:src/b.ts', message: 'UNTRUSTED ISSUE TEXT', severity: 'CRITICAL' },
      ] } : page;
    const response = new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: requested.includes('/api/issues/search?') ? requested : url });
    return response;
  });
  vi.stubGlobal('fetch', fetcher);
  try {
    const logPath = join(dir, 'events');
    await writeFile(logPath, '');
    const options = { runId: 'audit-run', operationId: 'audit-operation', logPath, store: new LocalCheckpointStore(dir) };
    const result = await runSandboxReadonlyAudit(options);
    expect(result.schedule).toEqual({ started: 1, completed: 1, failed: 0, stopReason: 'cycle-limit' });
    expect(result.report.cycles).toEqual({ claimed: 1, completed: 1 });
    expect(result.report.discoveredTasks).toBeNull();
    expect(result.report.discoveredIssues).toBe(2);
    expect(fetcher).toHaveBeenCalledTimes(3);
    const checkpoints = await options.store.list();
    expect(checkpoints.length).toBeGreaterThan(0);
    const saved = JSON.stringify(checkpoints);
    expect(saved).not.toContain('UNTRUSTED ISSUE TEXT');
    expect(saved.indexOf('issue-high')).toBeLessThan(saved.indexOf('issue-low'));
    await expect(runSandboxReadonlyAudit(options)).rejects.toThrow('reconciliation required');
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});

it('aborts an in-flight audit and retains its reconciliation fence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nightshield-audit-abort-'));
  const controller = new AbortController();
  let transportSignal: AbortSignal | undefined;
  let started!: () => void;
  const ready = new Promise<void>(resolveReady => { started = resolveReady; });
  const fetcher = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
    transportSignal = init?.signal ?? undefined;
    started();
    return new Promise<Response>(() => {});
  });
  vi.stubGlobal('fetch', fetcher);
  try {
    const logPath = join(dir, 'events');
    await writeFile(logPath, '');
    const options = { runId: 'cancel-run', operationId: 'cancel-operation', logPath, store: new LocalCheckpointStore(dir), signal: controller.signal };
    const pending = runSandboxReadonlyAudit(options);
    await ready;
    controller.abort();
    await expect(pending).rejects.toThrow('reconciliation required');
    expect(transportSignal?.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await readExecutionLog(logPath)).at(-1)?.type).toBe('reconciliation_required');
    await expect(runSandboxReadonlyAudit({ ...options, signal: undefined })).rejects.toThrow('reconciliation required');
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});
