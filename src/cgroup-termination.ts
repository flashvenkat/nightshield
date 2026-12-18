import { MAX_CGROUP_EVENTS_LENGTH, parseCgroupEvents } from './cgroup-events.js';

/**
 * Unintegrated primitive: no filesystem access or live transport is provided.
 * The trusted transport must already own an independently authorized, unique,
 * never-reused cgroup identity. It must enforce bounded, abortable operations,
 * including reading no more than maxBytes, and honor the supplied signal. A
 * read must return the complete snapshot, never a truncated prefix; oversized
 * or incomplete snapshots must fail. Transport and clock are trusted, and the
 * caller must not reuse the identity or race another actor against observation.
 * Aborting cannot undo a kill already issued. An implementation that ignores
 * cancellation can continue acting after this function returns.
 */
export interface CgroupTerminationTransport {
  kill(signal: AbortSignal): Promise<void>;
  readEvents(maxBytes: number, signal: AbortSignal): Promise<string>;
}

export interface CgroupTerminationOptions {
  timeoutMs: number;
  pollIntervalMs: number;
  maxReads: number;
  /** Trusted monotonic milliseconds; defaults to performance.now(). */
  now?: () => number;
}

export type CgroupTerminationResult =
  | { state: 'empty observed' }
  | { state: 'ambiguous' };

const MAX_TIMER_MS = 2_147_483_647;
const ambiguous: CgroupTerminationResult = { state: 'ambiguous' };

/**
 * Issue kill at most once and observe a bounded events snapshot. An empty
 * observation is not proof of containment, authorization, or worker readiness.
 * Timeouts, failures and clock anomalies fail closed; kill is never retried.
 */
export function validateCgroupTerminationOptions(options: CgroupTerminationOptions): void {
  if (!options || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > MAX_TIMER_MS ||
      !Number.isSafeInteger(options.pollIntervalMs) || options.pollIntervalMs <= 0 || options.pollIntervalMs > MAX_TIMER_MS ||
      !Number.isSafeInteger(options.maxReads) || options.maxReads <= 0 ||
      (options.now !== undefined && typeof options.now !== 'function')) {
    throw new RangeError('invalid cgroup termination options');
  }
}

export async function terminateCgroup(
  transport: CgroupTerminationTransport,
  options: CgroupTerminationOptions,
): Promise<CgroupTerminationResult> {
  validateCgroupTerminationOptions(options);
  const { timeoutMs, pollIntervalMs, maxReads, now = () => performance.now() } = options;
  let last: number;
  let deadline: number;
  try {
    last = now();
    deadline = last + timeoutMs;
    if (!Number.isFinite(last) || !Number.isFinite(deadline) || deadline <= last) return ambiguous;
  } catch {
    return ambiguous;
  }
  const controller = new AbortController();
  const validTime = (): boolean => {
    const current = now();
    if (!Number.isFinite(current) || current < last || current >= deadline) return false;
    last = current;
    return true;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<CgroupTerminationResult>(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(ambiguous);
    }, timeoutMs);
  });
  const work = async (): Promise<CgroupTerminationResult> => {
    try {
      if (!validTime()) return ambiguous;
      await transport.kill(controller.signal);
      if (controller.signal.aborted || !validTime()) return ambiguous;
      for (let i = 0; i < maxReads; i++) {
        const text = await transport.readEvents(MAX_CGROUP_EVENTS_LENGTH, controller.signal);
        if (controller.signal.aborted || !validTime()) return ambiguous;
        const events = parseCgroupEvents(text);
        if (events.state !== 'valid') return ambiguous;
        if (!events.populated) return { state: 'empty observed' };
        if (i + 1 === maxReads) return ambiguous;
        await new Promise<void>(resolve => {
          const onAbort = () => { clearTimeout(waitTimer); resolve(); };
          const waitTimer = setTimeout(() => {
            controller.signal.removeEventListener('abort', onAbort);
            resolve();
          }, pollIntervalMs);
          controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        if (controller.signal.aborted || !validTime()) return ambiguous;
      }
    } catch {
      return ambiguous;
    }
    return ambiguous;
  };
  try {
    return await Promise.race([work(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
}
