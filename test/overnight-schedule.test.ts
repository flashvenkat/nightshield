import { describe, expect, it, vi } from 'vitest';
import { MAX_OVERNIGHT_CYCLES, MAX_OVERNIGHT_DURATION_MS, runOvernightSchedule } from '../src/overnight-schedule.js';

function virtualOptions() {
  let now = 0;
  return {
    advance: (ms: number) => { now += ms; },
    options: {
      durationMs: 100,
      intervalMs: 10,
      maxCycles: 20,
      clock: () => now,
      wait: async (ms: number) => { now += ms; },
      task: async () => {},
    },
  };
}

describe('runOvernightSchedule', () => {
  it('uses a synthetic clock, caps the final wait, and never starts at the deadline', async () => {
    const { options } = virtualOptions();
    options.durationMs = 25;
    const wait = vi.fn(options.wait);
    const task = vi.fn(options.task);
    const result = await runOvernightSchedule({ ...options, wait, task });
    expect(result).toEqual({ started: 3, completed: 3, failed: 0, stopReason: 'deadline' });
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([10, 10, 5]);
    expect(task).toHaveBeenCalledTimes(3);
  });

  it('runs serially and bounds cycles even with a stationary clock and zero interval', async () => {
    const { options } = virtualOptions();
    let active = 0;
    let peak = 0;
    const task = async () => {
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
    };
    const result = await runOvernightSchedule({ ...options, task, intervalMs: 0, maxCycles: 3 });
    expect(peak).toBe(1);
    expect(result).toEqual({ started: 3, completed: 3, failed: 0, stopReason: 'cycle-limit' });
  });

  it('does not start another task when a task runs past the deadline', async () => {
    const { options, advance } = virtualOptions();
    const wait = vi.fn(options.wait);
    const result = await runOvernightSchedule({ ...options, wait, task: async () => advance(101) });
    expect(result).toEqual({ started: 1, completed: 1, failed: 0, stopReason: 'deadline' });
    expect(wait).not.toHaveBeenCalled();
  });

  it('never retries a rejected task even if aborted at the same time', async () => {
    const { options } = virtualOptions();
    const controller = new AbortController();
    const task = vi.fn(async () => { controller.abort(); throw new Error('unknown outcome'); });
    const result = await runOvernightSchedule({ ...options, task, signal: controller.signal });
    expect(result).toEqual({ started: 1, completed: 0, failed: 1, stopReason: 'task-error' });
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('reports wait failure without retrying or counting another task', async () => {
    const { options } = virtualOptions();
    const result = await runOvernightSchedule({ ...options, wait: async () => { throw new Error('wait'); } });
    expect(result).toEqual({ started: 1, completed: 1, failed: 0, stopReason: 'wait-error' });
  });

  it('honors abort before starting, during task, and during wait', async () => {
    const { options } = virtualOptions();
    const before = new AbortController();
    before.abort();
    expect(await runOvernightSchedule({ ...options, signal: before.signal })).toEqual({ started: 0, completed: 0, failed: 0, stopReason: 'aborted' });
    const duringTask = new AbortController();
    expect(await runOvernightSchedule({ ...options, signal: duringTask.signal, task: async () => duringTask.abort() })).toEqual({ started: 1, completed: 1, failed: 0, stopReason: 'aborted' });
    const duringWait = new AbortController();
    expect(await runOvernightSchedule({ ...options, signal: duringWait.signal, wait: async () => { duringWait.abort(); throw new Error('aborted'); } })).toEqual({ started: 1, completed: 1, failed: 0, stopReason: 'aborted' });
  });

  it('fails closed on invalid, backward, throwing, or insufficiently advanced clocks', async () => {
    const { options } = virtualOptions();
    for (const clock of [() => NaN, () => Infinity, () => -1, () => { throw new Error('clock'); }, () => Number.MAX_SAFE_INTEGER]) {
      expect((await runOvernightSchedule({ ...options, clock })).stopReason).toBe('clock-error');
    }
    let n = 2;
    expect((await runOvernightSchedule({ ...options, clock: () => n-- })).stopReason).toBe('clock-error');
    const result = await runOvernightSchedule({ ...options, wait: async () => {} });
    expect(result).toEqual({ started: 1, completed: 1, failed: 0, stopReason: 'clock-error' });
  });

  it('rejects invalid bounds and dependencies before executing any task', async () => {
    const { options } = virtualOptions();
    const task = vi.fn(options.task);
    for (const invalid of [
      { durationMs: 0 }, { durationMs: MAX_OVERNIGHT_DURATION_MS + 1 }, { durationMs: 1.5 },
      { intervalMs: -1 }, { intervalMs: Infinity }, { maxCycles: 0 },
      { maxCycles: MAX_OVERNIGHT_CYCLES + 1 }, { maxCycles: NaN }, { clock: null },
    ]) {
      await expect(runOvernightSchedule({ ...options, task, ...invalid } as typeof options)).rejects.toThrow(TypeError);
    }
    expect(task).not.toHaveBeenCalled();
  });
});
