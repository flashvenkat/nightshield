import { createHash } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { LocalCheckpointStore } from './checkpoints.js';
import { appendExecutionEvent, readExecutionLog } from './execution-report.js';
import { MAX_OVERNIGHT_DURATION_MS } from './overnight-schedule.js';
import { runSandboxReadonlyAudit } from './sandbox-readonly-audit.js';
import { runSandboxAuditChild } from './sandbox-audit-child.js';

type WindowRecord = { runId: string; startedAt: number; durationMs: number; intervalMs: number; maxCycles: number } & (
  | { version: 1 }
  | { version: 2; bootId: string; bootStartedMs: number }
);

async function bootClock(): Promise<{ id: string; milliseconds: number }> {
  const [idText, uptimeText] = await Promise.all([readFile('/proc/sys/kernel/random/boot_id', 'utf8'), readFile('/proc/uptime', 'utf8')]);
  const id = idText.trim();
  const match = /^(\d+)\.(\d{2})\s/.exec(uptimeText);
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id) || !match) throw new Error('Kernel clock unavailable');
  const milliseconds = Number(match[1]) * 1000 + Number(match[2]) * 10;
  if (!Number.isSafeInteger(milliseconds)) throw new Error('Kernel clock unavailable');
  return { id, milliseconds };
}

/**
 * Restricted read-only audit scheduler. Caller MUST hold one exclusive OS lock for
 * this private durable directory across the entire call, including all readers and
 * restarts. The directory, ancestors, system clock and filesystem are trusted and
 * must not be rolled back. The existing events.jsonl must be private and serialized.
 * No coding, inference, mutable task callback or automatic fence removal is provided.
 * Aborts prevent new cycles and interrupt waits; an in-flight audit must finish or
 * fail before return. Network reads have their own timeouts; filesystem stalls
 * cannot be forcibly bounded. The optional boot policy caps the window using Linux
 * uptime and rejects a changed boot ID; wall-only mode cannot detect all clock rollback.
 * Any partial claim or ambiguous log stops for manual reconciliation.
 */
export async function runSandboxAuditSchedule(options: {
  directory: string; runId: string; durationMs: number; intervalMs: number; maxCycles: number; signal?: AbortSignal;
  /** Trusted non-mutating local status observer; not an authorization boundary. */
  onWaiting?: () => void;
  /** Only for the locked CLI; requires an inherited descriptor for its held lock. */
  useAuditChild?: boolean;
  /** Boot-bound deadline rejects a reboot instead of trusting a rolled-back wall clock. */
  clockPolicy?: 'wall' | 'boot';
}): Promise<{ stopReason: 'deadline' | 'cycle-limit' | 'aborted'; completed: number }> {
  const { directory, runId, durationMs, intervalMs, maxCycles, signal } = options;
  if (typeof directory !== 'string' || !directory || typeof runId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(runId) ||
      !Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > MAX_OVERNIGHT_DURATION_MS ||
      !Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > MAX_OVERNIGHT_DURATION_MS ||
      !Number.isSafeInteger(maxCycles) || maxCycles < 1 || maxCycles > 100 ||
      (signal !== undefined && !(signal instanceof AbortSignal)) ||
      (options.onWaiting !== undefined && typeof options.onWaiting !== 'function') ||
      (options.useAuditChild !== undefined && typeof options.useAuditChild !== 'boolean') ||
      (options.clockPolicy !== undefined && options.clockPolicy !== 'wall' && options.clockPolicy !== 'boot')) throw new Error('Invalid audit schedule');
  const boot = options.clockPolicy === 'boot' ? await bootClock() : undefined;
  const manifestPath = join(directory, 'audit-window.json');
  const logPath = join(directory, 'events.jsonl');
  const existing = await readExecutionLog(logPath);
  let record: WindowRecord;
  try {
    const file = await open(manifestPath, 'wx', 0o600);
    try {
      record = boot
        ? { version: 2, runId, startedAt: Date.now(), durationMs, intervalMs, maxCycles, bootId: boot.id, bootStartedMs: boot.milliseconds }
        : { version: 1, runId, startedAt: Date.now(), durationMs, intervalMs, maxCycles };
      if (existing.length) throw new Error('Unexpected preexisting events');
      await file.writeFile(JSON.stringify(record));
      await file.sync();
    } finally { await file.close(); }
    const dir = await open(directory, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('Audit window unavailable; reconciliation required');
    try { record = JSON.parse(await readFile(manifestPath, 'utf8')) as WindowRecord; }
    catch { throw new Error('Audit window unavailable; reconciliation required'); }
  }
  const expectedKeys = boot ? 'bootId,bootStartedMs,durationMs,intervalMs,maxCycles,runId,startedAt,version' : 'durationMs,intervalMs,maxCycles,runId,startedAt,version';
  if (!record || typeof record !== 'object' || Object.keys(record).sort((a, b) => a.localeCompare(b)).join(',') !== expectedKeys ||
      record.runId !== runId || record.durationMs !== durationMs || record.intervalMs !== intervalMs ||
      record.maxCycles !== maxCycles || !Number.isSafeInteger(record.startedAt) || record.startedAt < 0 ||
      !Number.isSafeInteger(record.startedAt + durationMs) ||
      (boot ? record.version !== 2 || record.bootId !== boot.id || !Number.isSafeInteger(record.bootStartedMs) || record.bootStartedMs < 0 || record.bootStartedMs > boot.milliseconds || !Number.isSafeInteger(record.bootStartedMs + durationMs) : record.version !== 1)) {
    throw new Error('Audit window unavailable; reconciliation required');
  }
  const deadline = record.startedAt + durationMs;
  let previous = record.startedAt;
  let previousBoot = record.version === 2 ? record.bootStartedMs : 0;
  const readClock = async () => {
    const now = Date.now();
    if (!Number.isSafeInteger(now) || now < previous) throw new Error('Clock changed; reconciliation required');
    previous = now;
    let remaining = deadline - now;
    if (record.version === 2) {
      const current = await bootClock();
      if (current.id !== record.bootId || current.milliseconds < previousBoot) throw new Error('Boot clock changed; reconciliation required');
      previousBoot = current.milliseconds;
      remaining = Math.min(remaining, record.bootStartedMs + durationMs - current.milliseconds);
    }
    return { now, remaining };
  };
  const id = (cycle: number) => createHash('sha256').update(JSON.stringify(['sandbox-audit-schedule-v1', runId, cycle])).digest('hex');
  let completed = 0;
  let completedEvents = 0;
  let lastCompletion = record.startedAt;
  for (let cycle = 1; cycle <= maxCycles; cycle++) {
    const events = existing.filter(event => event.operationId === id(cycle));
    if (!events.length) break;
    const offset = events.length === 5 && (events[2].type === 'discovery_completed' || events[2].type === 'issue_discovery_completed') ? 1 : 0;
    const completion = events[2 + offset];
    if (events.length !== 4 + offset || events[0].type !== 'run_started' || events[1].type !== 'cycle_claimed' || events[1].cycle !== 1 ||
        completion?.type !== 'cycle_completed' || completion.cycle !== 1 || events[3 + offset]?.type !== 'run_completed') {
      throw new Error('Ambiguous audit cycle; reconciliation required');
    }
    for (const event of events) {
      const time = Date.parse(event.timestamp);
      if (time < lastCompletion) throw new Error('Clock changed; reconciliation required');
      lastCompletion = time;
    }
    completed++;
    completedEvents += events.length;
  }
  const recoveryEvents = existing.filter(event => event.operationId === runId);
  if (recoveryEvents.some(event => event.type !== 'recovery_observed') ||
      existing.length !== completedEvents + recoveryEvents.length ||
      Array.from({ length: maxCycles }, (_, index) => id(index + 1)).includes(runId)) {
    throw new Error('Unexpected audit events; reconciliation required');
  }
  for (const event of recoveryEvents) lastCompletion = Math.max(lastCompletion, Date.parse(event.timestamp));
  previous = Math.max(previous, lastCompletion);
  let recoveryPending = completed > 0;
  const store = new LocalCheckpointStore(directory);
  while (true) {
    if (signal?.aborted) return { stopReason: 'aborted', completed };
    let { now, remaining } = await readClock();
    if (remaining <= 0) return { stopReason: 'deadline', completed };
    if (completed >= maxCycles) return { stopReason: 'cycle-limit', completed };
    const next = completed === 0 ? now : lastCompletion + intervalMs;
    if (next > now) {
      options.onWaiting?.();
      try { await delay(Math.min(next - now, remaining), undefined, { signal }); }
      catch { if (signal?.aborted) return { stopReason: 'aborted', completed }; throw new Error('Audit wait failed'); }
      continue;
    }
    if (recoveryPending) {
      await appendExecutionEvent(logPath, { version: 1, operationId: runId, timestamp: new Date(now).toISOString(), type: 'recovery_observed' });
      recoveryPending = false;
    }
    if (signal?.aborted) return { stopReason: 'aborted', completed };
    ({ now, remaining } = await readClock());
    if (remaining <= 0) return { stopReason: 'deadline', completed };
    const operationId = id(completed + 1);
    if (options.useAuditChild) await runSandboxAuditChild(directory, operationId, Math.min(25_000, Math.max(1, remaining)), signal);
    else await runSandboxReadonlyAudit({ runId: operationId, operationId, logPath, store, signal });
    const events = await readExecutionLog(logPath);
    const event = events.at(-1);
    if (!event || event.operationId !== operationId || event.type !== 'run_completed') throw new Error('Ambiguous audit cycle; reconciliation required');
    lastCompletion = Date.parse(event.timestamp);
    ({ now } = await readClock());
    if (lastCompletion > now) throw new Error('Clock changed; reconciliation required');
    completed++;
  }
}
