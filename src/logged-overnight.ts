import { LocalCheckpointStore } from './checkpoints.js';
import { appendExecutionEvent, createMorningReport, readExecutionLog, type ExecutionEvent, type MorningReport } from './execution-report.js';
import { runOvernightSchedule, validateOvernightScheduleOptions, type OvernightScheduleOptions, type OvernightScheduleResult } from './overnight-schedule.js';
import { renderMorningHandoverEvents } from './morning-handover.js';
import { renderEvidenceDashboardEvents } from './evidence-dashboard.js';

/**
 * UNINTEGRATED local orchestration, not a launcher or authorization mechanism.
 * The caller supplies independent trusted fixed callbacks, clock, wait and timestamp;
 * callbacks are neither bounded nor isolated. The deadline prevents new starts only.
 * No model, worker, network service or overnight run is provided here.
 *
 * Use stable bounded non-sensitive IDs and an existing private trusted log and store.
 * Their directories and ancestors must already be durable and trusted, and log access
 * must be serialized (including readers). Claims are permanent, including partial
 * claims. There is no resume or deduplication across changed IDs or paths. Filesystem
 * durability and exclusive control are assumptions, not guarantees or authentication.
 * Any ambiguity requires human reconciliation; never automatically retry an effect.
 * A cycle_claimed event records a durable claim, not proof that a callback ran;
 * cycle_completed records a callback return, not independent worker verification.
 */
export interface LoggedOvernightOptions extends Omit<OvernightScheduleOptions, 'task'> {
  runId: string;
  operationId: string;
  logPath: string;
  store: LocalCheckpointStore;
  timestamp: () => string;
  task: (cycle: number, signal?: AbortSignal) => Promise<void>;
}

export interface LoggedOvernightResult {
  schedule: OvernightScheduleResult;
  report: MorningReport;
  /** Rendered from the same validated log snapshot as report; not persisted. */
  handover: string;
  /** Static HTML from the same log snapshot; not a live monitor or persisted file. */
  dashboard: string;
}

const idPattern = /^[A-Za-z0-9_-]{1,80}$/;

export async function runLoggedOvernight(options: LoggedOvernightOptions): Promise<LoggedOvernightResult> {
  if (!options || typeof options.runId !== 'string' || !idPattern.test(options.runId) ||
      typeof options.operationId !== 'string' || !idPattern.test(options.operationId) ||
      typeof options.logPath !== 'string' || options.logPath.length === 0 ||
      !(options.store instanceof LocalCheckpointStore) || typeof options.timestamp !== 'function' ||
      typeof options.task !== 'function') throw new TypeError('Invalid logged overnight options');
  validateOvernightScheduleOptions({ ...options, task: async () => {} });

  // Check before claiming: an operation already represented in the log is never reused.
  // Callers must serialize access to the private log across different operations.
  try {
    if ((await readExecutionLog(options.logPath)).some(event => event.operationId === options.operationId)) {
      throw new Error();
    }
  } catch { throw new Error('Log unavailable or operation already recorded; reconciliation required'); }

  // No logging on a failed claim: another invocation may be actively using the ID.
  try {
    await options.store.claimHandoff(JSON.stringify(['logged-overnight-run-v1', options.runId]));
    await options.store.claimHandoff(JSON.stringify(['logged-overnight-operation-v1', options.operationId]));
  } catch { throw new Error('Run claim unavailable; reconciliation required'); }

  const append = async (event: { type: 'run_started' | 'run_completed' | 'run_failed' | 'reconciliation_required' } | { type: 'cycle_claimed' | 'cycle_completed'; cycle: number }) => {
    const record = { version: 1 as const, operationId: options.operationId, timestamp: options.timestamp(), ...event } as ExecutionEvent;
    await appendExecutionEvent(options.logPath, record);
  };
  const reconcile = async () => {
    try { await append({ type: 'reconciliation_required' }); } catch { /* best effort only */ }
  };
  let cycle = 0;
  let effectStarted = false;
  let taskOrClaimFailed = false;
  let waitThrew = false;
  let previous = -1;
  let deadline: number | undefined;
  let gateStop: 'aborted' | 'deadline' | 'clock-error' | undefined;
  // Share monotonic validation across scheduler reads and the post-claim start gate.
  const clock = () => {
    try {
      const now = options.clock();
      if (!Number.isSafeInteger(now) || now < 0 || now < previous) return Number.NaN;
      previous = now;
      deadline ??= now + options.durationMs;
      return now;
    } catch { return Number.NaN; }
  };
  try {
    await append({ type: 'run_started' });
    let schedule = await runOvernightSchedule({
      ...options,
      clock,
      wait: async (ms, signal) => {
        try { await options.wait(ms, signal); } catch { waitThrew = true; throw new Error('Wait failed'); }
      },
      task: async signal => {
        const number = ++cycle;
        try {
          await options.store.claimHandoff(JSON.stringify(['logged-overnight-cycle-v1', options.runId, number]));
          // A claim is not evidence that the callback has run.
          await append({ type: 'cycle_claimed', cycle: number });
        } catch {
          taskOrClaimFailed = true;
          throw new Error('Cycle preparation failed');
        }
        if (signal?.aborted) gateStop = 'aborted';
        else {
          const now = clock();
          if (!Number.isSafeInteger(now)) gateStop = 'clock-error';
          else if (deadline === undefined || now >= deadline) gateStop = 'deadline';
        }
        if (gateStop) throw new Error('Start prevented');
        try {
          effectStarted = true;
          await options.task(number, signal);
          await append({ type: 'cycle_completed', cycle: number });
        } catch {
          taskOrClaimFailed = true;
          throw new Error('Cycle failed');
        }
      },
    });
    if (gateStop) schedule = { ...schedule, started: schedule.started - 1, failed: schedule.failed - 1, stopReason: gateStop };
    if (taskOrClaimFailed || (effectStarted && (schedule.stopReason === 'clock-error' || schedule.stopReason === 'wait-error' || schedule.stopReason === 'aborted' || waitThrew))) {
      throw new Error('Reconciliation required');
    }
    await append({ type: schedule.stopReason === 'deadline' || schedule.stopReason === 'cycle-limit' ? 'run_completed' : 'run_failed' });
    const events = await readExecutionLog(options.logPath);
    const report = createMorningReport(options.operationId, events);
    const handover = renderMorningHandoverEvents(options.operationId, events);
    const dashboard = renderEvidenceDashboardEvents(options.operationId, events);
    return { schedule, report, handover, dashboard };
  } catch {
    await reconcile();
    throw new Error('Logged overnight failed; reconciliation required');
  }
}
