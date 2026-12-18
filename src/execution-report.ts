import { open, readFile, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Only supply non-sensitive, caller-generated identifiers. Never log issue text, paths,
 * provider responses, exception messages, credentials or other untrusted free text. */
export type ExecutionEvent = {
  version: 1;
  operationId: string;
  timestamp: string;
} & (
  | { type: 'run_started' | 'run_completed' | 'run_failed' | 'reconciliation_required' }
  | { type: 'recovery_observed' }
  | { type: 'discovery_completed'; taskCount: number }
  | { type: 'issue_discovery_completed'; issueCount: number }
  | { type: 'candidate_stored'; candidateId: string; digest: string }
  | { type: 'task_started' | 'task_verified' | 'task_failed'; taskId: string }
  | { type: 'cycle_claimed' | 'cycle_completed'; cycle: number }
);

export interface MorningReport {
  operationId: string;
  status: 'incomplete' | 'completed' | 'failed' | 'reconciliation_required';
  firstEventAt: string | null;
  lastEventAt: string | null;
  discoveredTasks: number | null;
  discoveredIssues?: number;
  tasks: { started: number; verified: number; failed: number };
  eventCount: number;
  cycles?: { claimed: number; completed: number };
  recoveries?: number;
  candidate?: { operationId: string; digest: string };
}

const idPattern = /^[A-Za-z0-9_-]{1,80}$/;
const types = new Set(['run_started', 'run_completed', 'run_failed', 'reconciliation_required', 'discovery_completed', 'candidate_stored', 'task_started', 'task_verified', 'task_failed', 'cycle_claimed', 'cycle_completed', 'recovery_observed', 'issue_discovery_completed']);
const maxBytes = 4 * 1024 * 1024;

/** Validate at the boundary as callers may supply parsed JSON or untyped data. */
function validate(value: unknown): asserts value is ExecutionEvent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid execution event');
  const event = value as Record<string, unknown>;
  if (event.version !== 1 || typeof event.operationId !== 'string' || !idPattern.test(event.operationId) ||
      typeof event.type !== 'string' || !types.has(event.type) || typeof event.timestamp !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(event.timestamp)) throw new Error('Invalid execution event');
  const date = new Date(event.timestamp);
  if (!Number.isFinite(date.valueOf()) || date.toISOString() !== event.timestamp) throw new Error('Invalid execution event');
  const task = event.type.startsWith('task_');
  const discovery = event.type === 'discovery_completed';
  const issueDiscovery = event.type === 'issue_discovery_completed';
  const candidate = event.type === 'candidate_stored';
  const cycle = event.type === 'cycle_claimed' || event.type === 'cycle_completed';
  const allowed = new Set(['version', 'operationId', 'timestamp', 'type', ...(task ? ['taskId'] : []), ...(discovery ? ['taskCount'] : []), ...(issueDiscovery ? ['issueCount'] : []), ...(candidate ? ['candidateId', 'digest'] : []), ...(cycle ? ['cycle'] : [])]);
  if (Object.keys(event).some(key => !allowed.has(key)) ||
      (task && (typeof event.taskId !== 'string' || !idPattern.test(event.taskId))) ||
      (discovery && (!Number.isSafeInteger(event.taskCount) || (event.taskCount as number) < 0)) ||
      (issueDiscovery && (!Number.isSafeInteger(event.issueCount) || (event.issueCount as number) < 0)) ||
      (cycle && (!Number.isSafeInteger(event.cycle) || (event.cycle as number) < 1 || (event.cycle as number) > 10_000)) ||
      (candidate && (typeof event.candidateId !== 'string' || !idPattern.test(event.candidateId) || typeof event.digest !== 'string' || !/^[a-f0-9]{64}$/.test(event.digest)))) throw new Error('Invalid execution event');
}

/** Append and sync one JSONL record to a local file. The caller must exclusively control
 * the file and its private directory, serialize writers/readers, and reconcile partial
 * writes. The directory and its ancestors must already be durable and trusted; sync
 * the parent after each append so a newly created log entry is also persisted. An
 * error may occur after the append, which requires reconciliation, not a retry.
 * A successful append is not an authorization or an exactly-once guarantee. */
export async function appendExecutionEvent(path: string, event: ExecutionEvent): Promise<void> {
  validate(event);
  const line = `${JSON.stringify(event)}\n`;
  const file = await open(path, 'a', 0o600);
  try {
    if ((await file.stat()).size + Buffer.byteLength(line) > maxBytes) throw new Error('Execution log too large');
    await file.writeFile(line, 'utf8');
    await file.sync();
  } finally { await file.close(); }
  const directory = await open(dirname(path), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

/** Read a bounded log. Missing, truncated, malformed and incompatible logs fail closed. */
export async function readExecutionLog(path: string): Promise<ExecutionEvent[]> {
  if ((await stat(path)).size > maxBytes) throw new Error('Execution log too large');
  const data = await readFile(path, 'utf8');
  if (Buffer.byteLength(data) > maxBytes) throw new Error('Execution log too large');
  if (!data) return [];
  if (!data.endsWith('\n')) throw new Error('Invalid execution log');
  try {
    return data.slice(0, -1).split('\n').map(line => {
      const event: unknown = JSON.parse(line);
      validate(event);
      return event;
    });
  } catch { throw new Error('Invalid execution log'); }
}

/** Summarize recorded observations, not inferred repairs or verification. Task counts
 * are distinct IDs ever observed in each category and may overlap. Sequence is log
 * order, not timestamp order. Missing terminal events remain incomplete; reconciliation
 * is sticky and cannot be cleared by subsequent events. Use a unique ID for each run. */
export function createMorningReport(operationId: string, events: readonly ExecutionEvent[]): MorningReport {
  if (!idPattern.test(operationId)) throw new Error('Invalid operation identifier');
  const report: MorningReport = { operationId, status: 'incomplete', firstEventAt: null, lastEventAt: null, discoveredTasks: null, tasks: { started: 0, verified: 0, failed: 0 }, eventCount: 0 };
  const started = new Set<string>(), verified = new Set<string>(), failed = new Set<string>();
  const cyclesClaimed = new Set<number>(), cyclesCompleted = new Set<number>();
  for (const event of events) {
    validate(event);
    if (event.operationId !== operationId) continue;
    report.eventCount++;
    report.firstEventAt ??= event.timestamp;
    report.lastEventAt = event.timestamp;
    switch (event.type) {
      case 'run_started': if (report.status !== 'reconciliation_required') report.status = 'incomplete'; break;
      case 'run_completed': if (report.status !== 'reconciliation_required') report.status = 'completed'; break;
      case 'run_failed': if (report.status !== 'reconciliation_required') report.status = 'failed'; break;
      case 'reconciliation_required': report.status = 'reconciliation_required'; break;
      case 'recovery_observed': report.recoveries = (report.recoveries ?? 0) + 1; break;
      case 'discovery_completed': report.discoveredTasks = event.taskCount; break;
      case 'issue_discovery_completed': report.discoveredIssues = event.issueCount; break;
      case 'candidate_stored': report.candidate = { operationId: event.candidateId, digest: event.digest }; break;
      case 'task_started': started.add(event.taskId); break;
      case 'task_verified': verified.add(event.taskId); break;
      case 'task_failed': failed.add(event.taskId); break;
      case 'cycle_claimed': cyclesClaimed.add(event.cycle); break;
      case 'cycle_completed': cyclesCompleted.add(event.cycle); break;
    }
  }
  report.tasks = { started: started.size, verified: verified.size, failed: failed.size };
  if (cyclesClaimed.size || cyclesCompleted.size) report.cycles = { claimed: cyclesClaimed.size, completed: cyclesCompleted.size };
  return report;
}
