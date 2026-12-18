import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendExecutionEvent, createMorningReport, readExecutionLog, type ExecutionEvent } from '../src/execution-report.js';

const failure = vi.hoisted(() => ({ directory: '' }));
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, open: async (...args: Parameters<typeof original.open>) => {
    const handle = await original.open(...args);
    if (args[0] === failure.directory && args[1] === 'r') {
      vi.spyOn(handle, 'sync').mockRejectedValue(new Error('directory sync unavailable'));
    }
    return handle;
  } };
});

const timestamp = '2026-01-01T00:00:00.000Z';
const base = { version: 1 as const, operationId: 'run-1', timestamp };
const directories: string[] = [];
async function logPath() {
  const directory = await mkdtemp(join(tmpdir(), 'nightshield-report-'));
  directories.push(directory);
  return join(directory, 'events.jsonl');
}
afterEach(async () => { failure.directory = ''; await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

describe('local execution log and report', () => {
  it('round trips and summarizes observations without double-counting tasks', async () => {
    const path = await logPath();
    const events: ExecutionEvent[] = [
      { ...base, type: 'run_started' },
      { ...base, type: 'discovery_completed', taskCount: 2 },
      { ...base, type: 'task_started', taskId: 'task-1' },
      { ...base, type: 'task_started', taskId: 'task-1' },
      { ...base, type: 'task_verified', taskId: 'task-1' },
      { ...base, type: 'task_failed', taskId: 'task-2' },
      { ...base, operationId: 'other', type: 'run_completed' },
      { ...base, type: 'run_failed' },
    ];
    for (const event of events) await appendExecutionEvent(path, event);
    expect(await readExecutionLog(path)).toEqual(events);
    expect(createMorningReport('run-1', await readExecutionLog(path))).toEqual({
      operationId: 'run-1', status: 'failed', firstEventAt: timestamp, lastEventAt: timestamp,
      discoveredTasks: 2, tasks: { started: 1, verified: 1, failed: 1 }, eventCount: 7,
    });
    expect((await readFile(path, 'utf8')).split('\n')).toHaveLength(9);
  });

  it('fails closed if directory durability cannot be established after an append', async () => {
    const path = await logPath();
    failure.directory = directories[directories.length - 1];
    await expect(appendExecutionEvent(path, { ...base, type: 'run_started' })).rejects.toThrow('directory sync unavailable');
    expect(await readExecutionLog(path)).toEqual([{ ...base, type: 'run_started' }]);
    // The write may already exist: callers must reconcile rather than replay it.
  });

  it('distinguishes cycle claims from callback completions without inventing task activity', async () => {
    const path = await logPath();
    await appendExecutionEvent(path, { ...base, type: 'cycle_claimed', cycle: 1 });
    await appendExecutionEvent(path, { ...base, type: 'cycle_claimed', cycle: 2 });
    await appendExecutionEvent(path, { ...base, type: 'cycle_completed', cycle: 1 });
    const report = createMorningReport('run-1', await readExecutionLog(path));
    expect(report.cycles).toEqual({ claimed: 2, completed: 1 });
    expect(report.tasks).toEqual({ started: 0, verified: 0, failed: 0 });
    for (const cycle of [0, -1, 1.5, 10_001]) {
      await expect(appendExecutionEvent(path, { ...base, type: 'cycle_claimed', cycle })).rejects.toThrow('Invalid execution event');
    }
  });

  it('reports missing completion conservatively and keeps reconciliation sticky', () => {
    expect(createMorningReport('run-1', []).status).toBe('incomplete');
    expect(createMorningReport('run-1', [
      { ...base, type: 'run_started' }, { ...base, type: 'reconciliation_required' },
      { ...base, type: 'run_started' }, { ...base, type: 'run_completed' },
    ]).status).toBe('reconciliation_required');
    expect(createMorningReport('run-1', [{ ...base, type: 'run_completed' }]).status).toBe('completed');
  });

  it('rejects arbitrary fields, invalid values, and damaged or truncated records', async () => {
    const path = await logPath();
    await expect(appendExecutionEvent(path, { ...base, type: 'run_failed', error: 'secret' } as ExecutionEvent)).rejects.toThrow('Invalid execution event');
    await expect(appendExecutionEvent(path, { ...base, timestamp: '2026-02-30T00:00:00.000Z', type: 'run_started' })).rejects.toThrow();
    await expect(appendExecutionEvent(path, { ...base, type: 'discovery_completed', taskCount: -1 })).rejects.toThrow();
    for (const issueCount of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(appendExecutionEvent(path, { ...base, type: 'issue_discovery_completed', issueCount })).rejects.toThrow('Invalid execution event');
    }
    expect(createMorningReport('run-1', [{ ...base, type: 'issue_discovery_completed', issueCount: 2 }])).toMatchObject({ discoveredTasks: null, discoveredIssues: 2 });
    await expect(readExecutionLog(path)).rejects.toThrow();
    await writeFile(path, JSON.stringify({ ...base, type: 'run_started' }));
    await expect(readExecutionLog(path)).rejects.toThrow('Invalid execution log');
    await writeFile(path, '{broken}\n');
    await expect(readExecutionLog(path)).rejects.toThrow('Invalid execution log');
    await writeFile(path, '');
    expect(await readExecutionLog(path)).toEqual([]);
    await writeFile(path, 'x'.repeat(4 * 1024 * 1024 + 1));
    await expect(readExecutionLog(path)).rejects.toThrow('too large');
    await expect(appendExecutionEvent(path, { ...base, type: 'run_started' })).rejects.toThrow('too large');
  });
});
