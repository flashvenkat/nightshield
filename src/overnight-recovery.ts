import { createMorningReport, readExecutionLog, type ExecutionEvent, type MorningReport } from './execution-report.js';

export interface OvernightRecoveryObservation {
  report: MorningReport;
  /** Claims lacking a later recorded completion; a claim does not prove execution. */
  unresolvedCycles: number[];
  /** Duplicate, out-of-order, or unmatched cycle records were observed. */
  inconsistentCycleRecords: boolean;
  /** This inspection never establishes safe replay, even for a completed log. */
  replayAuthorized: false;
}

/**
 * Inspect one validated, serialized log snapshot without modifying it or fences.
 * It cannot see an unlogged effect, authenticate the log, check a live worker,
 * or authorize a replay. Every prior claim requires independent reconciliation.
 */
export function inspectOvernightEvents(operationId: string, events: readonly ExecutionEvent[]): OvernightRecoveryObservation {
  const report = createMorningReport(operationId, events);
  const claimed = new Set<number>();
  const completed = new Set<number>();
  const pending = new Set<number>();
  let inconsistentCycleRecords = false;
  for (const event of events) {
    if (event.operationId !== operationId) continue;
    if (event.type === 'cycle_claimed') {
      if (claimed.has(event.cycle) || completed.has(event.cycle)) inconsistentCycleRecords = true;
      claimed.add(event.cycle);
      pending.add(event.cycle);
    } else if (event.type === 'cycle_completed') {
      if (!claimed.has(event.cycle) || completed.has(event.cycle)) inconsistentCycleRecords = true;
      completed.add(event.cycle);
      pending.delete(event.cycle);
    }
  }
  return {
    report,
    unresolvedCycles: [...pending].sort((a, b) => a - b),
    inconsistentCycleRecords,
    replayAuthorized: false,
  };
}

/** Missing, truncated or invalid logs reject; the caller must serialize access. */
export async function inspectOvernightLog(operationId: string, logPath: string): Promise<OvernightRecoveryObservation> {
  return inspectOvernightEvents(operationId, await readExecutionLog(logPath));
}
