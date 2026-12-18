import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readExecutionLog } from './execution-report.js';

/** Read-only summary of audit events; does not authenticate evidence or authorize replay. */
export async function createSandboxAuditReport(directory: string) {
  const manifest: unknown = JSON.parse(await readFile(join(directory, 'audit-window.json'), 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Invalid audit window');
  const m = manifest as Record<string, unknown>;
  if ((m.version !== 1 && m.version !== 2) || typeof m.runId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(m.runId) ||
      !Number.isSafeInteger(m.maxCycles) || (m.maxCycles as number) < 1 || (m.maxCycles as number) > 100 ||
      (m.version === 2 && (typeof m.bootId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(m.bootId) ||
        !Number.isSafeInteger(m.bootStartedMs) || (m.bootStartedMs as number) < 0))) throw new Error('Invalid audit window');
  const events = await readExecutionLog(join(directory, 'events.jsonl'));
  const ids = Array.from({ length: m.maxCycles as number }, (_, index) => createHash('sha256').update(JSON.stringify(['sandbox-audit-schedule-v1', m.runId, index + 1])).digest('hex'));
  if (ids.includes(m.runId) || events.some(event => event.operationId !== m.runId && !ids.includes(event.operationId)) ||
      events.some(event => event.operationId === m.runId && event.type !== 'recovery_observed')) throw new Error('Invalid audit events');
  let completed = 0;
  let unresolved = 0;
  let latestIssueCount: number | null = null;
  for (const id of ids) {
    const cycle = events.filter(event => event.operationId === id);
    if (!cycle.length) continue;
    const discovery = cycle.length === 5 && (cycle[2].type === 'discovery_completed' || cycle[2].type === 'issue_discovery_completed') ? cycle[2] : undefined;
    const offset = discovery ? 1 : 0;
    const completion = cycle[2 + offset];
    if (cycle.length === 4 + offset && cycle[0].type === 'run_started' && cycle[1].type === 'cycle_claimed' && cycle[1].cycle === 1 &&
        completion?.type === 'cycle_completed' && completion.cycle === 1 && cycle[3 + offset]?.type === 'run_completed') {
      completed++;
      latestIssueCount = discovery?.type === 'issue_discovery_completed' ? discovery.issueCount : null;
    } else unresolved++;
  }
  return { runId: m.runId, completedAudits: completed, unresolvedAudits: unresolved, latestIssueCount,
    recoveriesRecorded: events.filter(event => event.type === 'recovery_observed').length,
    firstEventAt: events[0]?.timestamp ?? null, lastEventAt: events.at(-1)?.timestamp ?? null };
}

/** Markdown uses only validated identifiers, timestamps and computed numbers. */
export async function renderSandboxAuditHandover(directory: string): Promise<string> {
  const r = await createSandboxAuditReport(directory);
  return `# NightShield read-only audit handover\n\n- Run: ${r.runId}\n- First event (UTC): ${r.firstEventAt ?? 'not recorded'}\n- Last event (UTC): ${r.lastEventAt ?? 'not recorded'}\n- Completed audit cycles: ${r.completedAudits}\n- Unresolved audit cycles: ${r.unresolvedAudits}\n- Recovery observations recorded: ${r.recoveriesRecorded}\n- Latest completed issue discovery count: ${r.latestIssueCount ?? 'not recorded'}\n- Coding tasks and candidates: not evaluated by this report\n\nThe audit is configured to check the fixed historical sandbox-main analysis revision; recorded completion is not independent verification. It does not run a new analysis or quality-gate query; older audit cycles did not query issues. Event logs do not authenticate themselves. Missing or ambiguous outcomes require manual reconciliation. No inference, repair application or six-hour run is implied.\n`;
}

/** Static, script-free view of the same validated summary. */
export async function renderSandboxAuditDashboard(directory: string): Promise<string> {
  const text = await renderSandboxAuditHandover(directory);
  const escaped = text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>NightShield audit dashboard</title><style>body{font:16px system-ui;max-width:65rem;margin:2rem auto;padding:1rem;background:#101827;color:#edf2f8}pre{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.6}</style></head><body><h1>Read-only audit dashboard</h1><p>Static evidence snapshot, not a live monitor.</p><pre>${escaped}</pre></body></html>\n`;
}
