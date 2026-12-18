/**
 * Local, in-memory scheduling only: not durable, not a live workflow, and not
 * a production-readiness claim. The caller supplies all effects. Running tasks
 * cannot be forcibly stopped; tasks and waits must cooperate with the signal.
 */
export const MAX_OVERNIGHT_DURATION_MS = 6 * 60 * 60 * 1000;
export const MAX_OVERNIGHT_CYCLES = 10_000;

export type OvernightStopReason =
  | 'deadline'
  | 'cycle-limit'
  | 'aborted'
  | 'task-error'
  | 'wait-error'
  | 'clock-error';

export interface OvernightScheduleOptions {
  durationMs: number;
  intervalMs: number;
  maxCycles: number;
  clock: () => number;
  wait: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  task: (signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

export interface OvernightScheduleResult {
  started: number;
  completed: number;
  failed: number;
  stopReason: OvernightStopReason;
}

/**
 * Runs tasks serially, waiting intervalMs after each successful completion.
 * The deadline prevents new starts, not completion of an already running task.
 * A rejected task is never retried, including when its outcome is ambiguous.
 * clock must return nonnegative integer milliseconds from a monotonic source;
 * wait must not resolve before its requested duration has elapsed on that clock.
 */
export function validateOvernightScheduleOptions(options: OvernightScheduleOptions): void {
  const { durationMs, intervalMs, maxCycles, clock, wait, task, signal } = options;
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > MAX_OVERNIGHT_DURATION_MS ||
      !Number.isSafeInteger(intervalMs) || intervalMs < 0 ||
      !Number.isSafeInteger(maxCycles) || maxCycles <= 0 || maxCycles > MAX_OVERNIGHT_CYCLES ||
      typeof clock !== 'function' || typeof wait !== 'function' || typeof task !== 'function' ||
      (signal !== undefined && !(signal instanceof AbortSignal))) {
    throw new TypeError('Invalid overnight schedule options');
  }
}

export async function runOvernightSchedule(options: OvernightScheduleOptions): Promise<OvernightScheduleResult> {
  validateOvernightScheduleOptions(options);
  const { durationMs, intervalMs, maxCycles, clock, wait, task, signal } = options;
  let started = 0;
  let completed = 0;
  let failed = 0;
  const result = (stopReason: OvernightStopReason): OvernightScheduleResult => ({ started, completed, failed, stopReason });
  let previous = -1;
  const readClock = (): number | undefined => {
    try {
      const now = clock();
      if (!Number.isSafeInteger(now) || now < 0 || now < previous) return undefined;
      previous = now;
      return now;
    } catch {
      return undefined;
    }
  };

  if (signal?.aborted) return result('aborted');
  let now = readClock();
  if (now === undefined || !Number.isSafeInteger(now + durationMs)) return result('clock-error');
  const deadline = now + durationMs;

  while (true) {
    if (signal?.aborted) return result('aborted');
    now = readClock();
    if (now === undefined) return result('clock-error');
    if (now >= deadline) return result('deadline');
    if (started >= maxCycles) return result('cycle-limit');

    started++;
    try {
      await task(signal);
      completed++;
    } catch {
      failed++;
      return result('task-error');
    }
    if (signal?.aborted) return result('aborted');
    now = readClock();
    if (now === undefined) return result('clock-error');
    if (now >= deadline) return result('deadline');
    if (started >= maxCycles) return result('cycle-limit');

    const delay = Math.min(intervalMs, deadline - now);
    if (delay > 0) {
      try {
        await wait(delay, signal);
      } catch {
        return result(signal?.aborted ? 'aborted' : 'wait-error');
      }
      if (signal?.aborted) return result('aborted');
      const afterWait = readClock();
      if (afterWait === undefined || afterWait - now < delay) return result('clock-error');
    }
  }
}
