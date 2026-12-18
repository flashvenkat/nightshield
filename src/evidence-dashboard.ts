import { readExecutionLog, type ExecutionEvent } from './execution-report.js';
import { inspectOvernightEvents } from './overnight-recovery.js';

const escapeHtml = (value: string | number) => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

export type DataProvenance = 'simulated' | 'historical' | 'live';

export interface DashboardMetadata {
  dataProvenance?: DataProvenance;
  sonar?: {
    projectKey: string;
    branch: string;
    revision?: string;
    analysisId?: string;
    qualityGate?: 'OK' | 'ERROR' | 'WARN' | 'UNKNOWN';
  };
  provider?: {
    name: string;
    model: string;
    requestsAttempted: number;
    requestsSucceeded: number;
    rateLimitedCount: number;
    budgetMax?: number;
    cooldownActive?: boolean;
  };
  pendingApprovals?: readonly string[];
}

export function formatRuntimeDuration(firstEventAt: string | null, lastEventAt: string | null): string {
  if (!firstEventAt || !lastEventAt) return 'not recorded';
  const start = Date.parse(firstEventAt);
  const end = Date.parse(lastEventAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 'not recorded';
  const totalSeconds = Math.floor((end - start) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function deriveAgentActivity(events: readonly ExecutionEvent[], operationId: string): Array<[string, string]> {
  const opEvents = events.filter(e => e.operationId === operationId);
  const hasIssueDiscovery = opEvents.some(e => e.type === 'issue_discovery_completed' || e.type === 'discovery_completed');
  const hasTaskStart = opEvents.some(e => e.type === 'task_started');
  const hasVerify = opEvents.some(e => e.type === 'task_verified' || e.type === 'task_failed');
  const hasTerminal = opEvents.some(e => e.type === 'run_completed' || e.type === 'run_failed' || e.type === 'reconciliation_required');
  return [
    ['Sentinel (Discovery)', hasIssueDiscovery ? 'completed' : 'pending / not recorded'],
    ['Engineer (Remediation)', hasTaskStart ? 'invoked' : 'not invoked'],
    ['Verification (Test & Diff)', hasVerify ? 'executed' : 'not executed'],
    ['Reporter (Morning Report)', hasTerminal ? 'generated' : 'in progress / incomplete'],
  ];
}

/**
 * Static read-only view of validated observations, not a live monitor or an
 * authorization mechanism. Caller must serialize access and protect output.
 * No scripts, network requests, controls, or automatic replay are provided.
 */
export function renderEvidenceDashboardEvents(
  operationId: string,
  events: readonly ExecutionEvent[],
  metadata?: DashboardMetadata
): string {
  const { report, unresolvedCycles, inconsistentCycleRecords } = inspectOvernightEvents(operationId, events);
  const provenance: DataProvenance = metadata?.dataProvenance ?? 'historical';
  const duration = formatRuntimeDuration(report.firstEventAt, report.lastEventAt);
  const agentActivity = deriveAgentActivity(events, operationId);
  const opEvents = events.filter(e => e.operationId === operationId);
  const timelineRows = opEvents.slice(-50);

  const summaryRows: Array<[string, string | number]> = [
    ['Data provenance', provenance.toUpperCase()],
    ['Operation', report.operationId],
    ['Recorded status', report.status],
    ['Runtime duration', duration],
    ['Recorded events', report.eventCount],
    ['First event (UTC)', report.firstEventAt ?? 'not recorded'],
    ['Last event (UTC)', report.lastEventAt ?? 'not recorded'],
    ['Discovered tasks', report.discoveredTasks ?? 'not recorded'],
    ['Sonar issues observed', report.discoveredIssues ?? 'not recorded'],
    ['Tasks started', report.tasks.started],
    ['Tasks recorded as verified', report.tasks.verified],
    ['Tasks recorded as failed', report.tasks.failed],
    ['Cycles claimed', report.cycles?.claimed ?? 0],
    ['Cycles completed', report.cycles?.completed ?? 0],
    ['Recovery observations', report.recoveries ?? 0],
    ['Unresolved cycle claims', unresolvedCycles.length ? unresolvedCycles.join(', ') : 'none recorded'],
    ['Inconsistent cycle records', inconsistentCycleRecords ? 'yes' : 'none detected'],
    ['Candidate identifier', report.candidate?.operationId ?? 'not recorded'],
    ['Candidate SHA-256', report.candidate?.digest ?? 'not recorded'],
    ['Pending human approvals', metadata?.pendingApprovals?.length ? metadata.pendingApprovals.join(', ') : 'none recorded'],
  ];

  const sonarRows: Array<[string, string | number]> = metadata?.sonar
    ? [
        ['Sonar project', metadata.sonar.projectKey],
        ['Branch', metadata.sonar.branch],
        ['Revision', metadata.sonar.revision ?? 'not recorded'],
        ['Analysis ID', metadata.sonar.analysisId ?? 'not recorded'],
        ['Quality gate', metadata.sonar.qualityGate ?? 'UNKNOWN'],
      ]
    : [['SonarQube quality status', 'not queried in this run']];

  const providerRows: Array<[string, string | number]> = metadata?.provider
    ? [
        ['Provider', metadata.provider.name],
        ['Model route', metadata.provider.model],
        ['Requests attempted', metadata.provider.requestsAttempted],
        ['Requests succeeded', metadata.provider.requestsSucceeded],
        ['HTTP 429 rate limits', metadata.provider.rateLimitedCount],
        ['Budget limit', metadata.provider.budgetMax ?? 'not specified'],
        ['Cooldown active', metadata.provider.cooldownActive ? 'yes' : 'no'],
      ]
    : [['Provider usage', 'no model provider invoked']];

  const renderTable = (caption: string, rows: Array<[string, string | number]>) =>
    `<table><caption>${escapeHtml(caption)}</caption><tbody>${rows.map(([label, value]) => `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`).join('')}</tbody></table>`;

  const timelineHtml = timelineRows.length
    ? `<table><caption>Execution timeline (latest ${timelineRows.length} events)</caption><thead><tr><th>Timestamp (UTC)</th><th>Event</th><th>Details</th></tr></thead><tbody>${timelineRows.map(ev => {
        const detail = 'cycle' in ev ? `cycle=${ev.cycle}` : 'taskId' in ev ? `task=${ev.taskId}` : 'taskCount' in ev ? `tasks=${ev.taskCount}` : 'issueCount' in ev ? `issues=${ev.issueCount}` : 'candidateId' in ev ? `candidate=${ev.candidateId}` : '-';
        return `<tr><td>${escapeHtml(ev.timestamp)}</td><td>${escapeHtml(ev.type)}</td><td>${escapeHtml(detail)}</td></tr>`;
      }).join('')}</tbody></table>`
    : '<p>No execution events recorded for this operation.</p>';

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>NightShield evidence dashboard</title>
<style>body{font:16px system-ui,sans-serif;background:#101827;color:#e8edf5;max-width:64rem;margin:2rem auto;padding:0 1rem}h1,h2{color:#a9d7ff}table{border-collapse:collapse;width:100%;margin:1rem 0 2rem}th,td{text-align:left;border-bottom:1px solid #40516a;padding:.65rem;overflow-wrap:anywhere}th{width:40%}.badge{display:inline-block;padding:.2rem .6rem;border-radius:4px;font-weight:600;font-size:.85rem;background:#24344d;color:#a9d7ff;border:1px solid #40516a}.notice{border-left:4px solid #ffc36b;padding:1rem;background:#293041;line-height:1.5}</style></head>
<body><h1>NightShield evidence dashboard <span class="badge">${escapeHtml(provenance.toUpperCase())}</span></h1><p>You sleep. We secure. — Static snapshot of recorded local events (${escapeHtml(provenance)} data); not a live status monitor.</p>
<p class="notice">Recorded outcomes are not independent verification of a repair, Sonar analysis, isolation, or termination. Claims do not prove execution. Replay is not authorized; ambiguous effects and retained fences require manual reconciliation.</p>
${renderTable('Morning report & recorded observations', summaryRows)}
${renderTable('Agent activity', agentActivity)}
${renderTable('SonarQube quality status', sonarRows)}
${renderTable('Provider usage', providerRows)}
<h2>Execution timeline</h2>
${timelineHtml}
</body></html>\n`;
}

/** Missing or invalid logs reject. This does not publish or persist the view. */
export async function renderEvidenceDashboard(
  operationId: string,
  logPath: string,
  metadata?: DashboardMetadata
): Promise<string> {
  return renderEvidenceDashboardEvents(operationId, await readExecutionLog(logPath), metadata);
}
