import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { readExecutionLog } from '../src/execution-report.js';
import { runLoggedOvernight, type LoggedOvernightOptions } from '../src/logged-overnight.js';
import { inspectOvernightLog } from '../src/overnight-recovery.js';

const dirs: string[] = [];
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'logged-overnight-'));
  dirs.push(dir);
  const logPath = join(dir, 'events');
  await writeFile(logPath, '');
  let now = 0;
  const task = vi.fn(async (_cycle: number) => {});
  const options: LoggedOvernightOptions = {
    runId: 'run-1', operationId: 'op-1', logPath, store: new LocalCheckpointStore(dir),
    durationMs: 25, intervalMs: 10, maxCycles: 10, clock: () => now,
    wait: async ms => { now += ms; }, task, timestamp: () => '2026-01-01T00:00:00.000Z',
  };
  return { dir, options, task };
}
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

describe('unintegrated logged overnight', () => {
  it('runs serially under scheduler bounds and returns the structured report', async () => {
    const { options, task, dir } = await setup();
    const { schedule, report, handover, dashboard } = await runLoggedOvernight(options);
    expect(schedule).toEqual({ started: 3, completed: 3, failed: 0, stopReason: 'deadline' });
    expect(task.mock.calls.map(call => call[0])).toEqual([1, 2, 3]);
    expect(report.status).toBe('completed');
    expect(report.tasks).toEqual({ started: 0, verified: 0, failed: 0 });
    expect(report.cycles).toEqual({ claimed: 3, completed: 3 });
    expect(handover).toContain('Recorded status: completed');
    expect(handover).toContain('Cycles claimed: 3\n- Cycles completed: 3');
    expect(handover).toContain('not independently verified repairs or Sonar analysis');
    expect(dashboard).toContain('<th scope="row">Recorded status</th><td>completed</td>');
    expect(dashboard).toContain('<th scope="row">Cycles completed</th><td>3</td>');
    expect(dashboard).toContain('Replay is not authorized');
    expect((await readdir(dir)).filter(name => name.endsWith('.lock'))).toHaveLength(5);
  });

  it('never retries a rejected effect and hides its message', async () => {
    const { options } = await setup();
    const task = vi.fn(async () => { throw new Error('secret effect'); });
    await expect(runLoggedOvernight({ ...options, task })).rejects.toThrow('reconciliation required');
    expect(task).toHaveBeenCalledTimes(1);
    expect((await readExecutionLog(options.logPath)).at(-1)?.type).toBe('reconciliation_required');
    await expect(runLoggedOvernight({ ...options, task })).rejects.not.toThrow('secret effect');
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('fences concurrent duplicate runs without extra or misleading log events', async () => {
    const { options, task } = await setup();
    const results = await Promise.allSettled([runLoggedOvernight(options), runLoggedOvernight(options)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
    expect(task).toHaveBeenCalledTimes(3);
    expect((await readExecutionLog(options.logPath)).filter(e => e.type === 'run_completed')).toHaveLength(1);
  });

  it('fails closed on validation and partial claims before invoking a cycle', async () => {
    const { options, task, dir } = await setup();
    await expect(runLoggedOvernight({ ...options, durationMs: 0 })).rejects.toThrow(TypeError);
    expect((await readdir(dir)).filter(name => name.endsWith('.lock'))).toHaveLength(0);
    vi.spyOn(options.store, 'claimHandoff').mockRejectedValueOnce(new Error('private path'));
    await expect(runLoggedOvernight(options)).rejects.toThrow('reconciliation required');
    expect(await readExecutionLog(options.logPath)).toEqual([]);
    expect(task).not.toHaveBeenCalled();
  });

  it('stops on logging failure after a cycle claim or effect and records a best effort marker', async () => {
    for (const failAt of [2, 3]) {
      const { options, task } = await setup();
      let calls = 0;
      const timestamp = () => { if (++calls === failAt) throw new Error('sensitive'); return '2026-01-01T00:00:00.000Z'; };
      await expect(runLoggedOvernight({ ...options, maxCycles: 1, timestamp })).rejects.toThrow('reconciliation required');
      expect(task).toHaveBeenCalledTimes(failAt === 2 ? 0 : 1);
      expect((await readExecutionLog(options.logPath)).at(-1)?.type).toBe('reconciliation_required');
      await expect(runLoggedOvernight(options)).rejects.toThrow('reconciliation required');
      expect(task).toHaveBeenCalledTimes(failAt === 2 ? 0 : 1);
    }
  });

  it('does not mask a real post-effect log write failure', async () => {
    const { options, task } = await setup();
    const effect = vi.fn(async () => {
      await rename(options.logPath, `${options.logPath}.old`);
      await mkdir(options.logPath);
    });
    await expect(runLoggedOvernight({ ...options, task: effect, maxCycles: 1 })).rejects.toThrow('reconciliation required');
    expect(effect).toHaveBeenCalledTimes(1);
    await expect(runLoggedOvernight(options)).rejects.toThrow('reconciliation required');
    expect(task).not.toHaveBeenCalled();
  });

  it('rechecks the deadline after slow claim and log preparation', async () => {
    const { options, task } = await setup();
    let now = 0;
    let stamps = 0;
    const result = await runLoggedOvernight({ ...options, clock: () => now, timestamp: () => {
      if (++stamps === 2) now = options.durationMs;
      return '2026-01-01T00:00:00.000Z';
    } });
    expect(result.schedule).toEqual({ started: 0, completed: 0, failed: 0, stopReason: 'deadline' });
    expect(task).not.toHaveBeenCalled();
    expect(result.report.tasks.started).toBe(0);
    expect(result.report.cycles).toEqual({ claimed: 1, completed: 0 });
  });

  it('handles abort and monotonic/wait errors without additional cycles', async () => {
    const pre = await setup();
    const controller = new AbortController(); controller.abort();
    expect((await runLoggedOvernight({ ...pre.options, signal: controller.signal })).schedule.stopReason).toBe('aborted');
    expect(pre.task).not.toHaveBeenCalled();
    const afterAbort = await setup();
    const controllerAfter = new AbortController();
    await expect(runLoggedOvernight({ ...afterAbort.options, signal: controllerAfter.signal, task: async () => { controllerAfter.abort(); } })).rejects.toThrow('reconciliation required');
    expect((await readExecutionLog(afterAbort.options.logPath)).at(-1)?.type).toBe('reconciliation_required');
    const backwards = await setup();
    let ticks = 2;
    expect((await runLoggedOvernight({ ...backwards.options, clock: () => ticks-- })).schedule.stopReason).toBe('clock-error');
    expect(backwards.task).not.toHaveBeenCalled();
    const after = await setup();
    await expect(runLoggedOvernight({ ...after.options, wait: async () => { throw Error('secret'); } })).rejects.toThrow('reconciliation required');
    expect(after.task).toHaveBeenCalledTimes(1);
    expect((await readExecutionLog(after.options.logPath)).at(-1)?.type).toBe('reconciliation_required');
    const afterClock = await setup();
    let n = 0;
    await expect(runLoggedOvernight({ ...afterClock.options, clock: () => ++n < 4 ? 10 : 9 })).rejects.toThrow('reconciliation required');
    expect(afterClock.task).toHaveBeenCalledTimes(1);
  });

  it('survives an actual killed child after an effect and refuses replay in a new process', async () => {
    const { dir } = await setup();
    const args = [resolve('node_modules/vite-node/vite-node.mjs'), resolve('test/fixtures/logged-overnight-crash-child.ts'), dir];
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let retry: ReturnType<typeof spawn> | undefined;
    try {
      await new Promise<void>((resolveReady, reject) => {
        let output = '';
        const timer = setTimeout(() => reject(new Error('child did not reach effect')), 10_000);
        child.stdout.on('data', chunk => {
          output += String(chunk);
          if (output.includes('EFFECT\n')) { clearTimeout(timer); resolveReady(); }
        });
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('exit', () => { clearTimeout(timer); reject(new Error('child exited before effect')); });
      });
      const exited = once(child, 'exit');
      expect(child.kill('SIGKILL')).toBe(true);
      expect((await exited)[1]).toBe('SIGKILL');
      retry = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      retry.stdout!.on('data', chunk => { text += String(chunk); });
      const [code] = await once(retry, 'exit');
      expect(code).toBe(0);
      expect(text).toContain('REFUSED');
      expect(await readFile(join(dir, 'effect'), 'utf8')).toBe('effect');
      const observation = await inspectOvernightLog('crash-operation', join(dir, 'events'));
      expect(observation.report.status).toBe('incomplete');
      expect(observation.unresolvedCycles).toEqual([1]);
      expect(observation.replayAuthorized).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      if (retry && retry.exitCode === null && retry.signalCode === null) retry.kill('SIGKILL');
    }
  }, 20_000);
});
