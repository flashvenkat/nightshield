import { formatRuntimeDuration, type DashboardMetadata } from './evidence-dashboard.js';
import { createMorningReport, readExecutionLog, type ExecutionEvent } from './execution-report.js';

/**
 * Render only validated local observations. This does not verify effects, authorize
 * repairs, reconcile fences, or establish that a worker or analysis was genuine.
 * The caller must serialize log access and protect the resulting report.
 */
export async function renderMorningHandover(
  operationId: string,
  logPath: string,
  metadata?: DashboardMetadata
): Promise<string> {
  return renderMorningHandoverEvents(operationId, await readExecutionLog(logPath), metadata);
}

/** Render a validated event snapshot; does not persist or independently verify it. */
export function renderMorningHandoverEvents(
  operationId: string,
  events: readonly ExecutionEvent[],
  metadata?: DashboardMetadata
): string {
  const report = createMorningReport(operationId, events);
  const provenance = metadata?.dataProvenance ?? 'historical';
  const duration = formatRuntimeDuration(report.firstEventAt, report.lastEventAt);
  const lines = [
    '# NightShield morning handover',
    '',
    `This is a snapshot of recorded events (${provenance} data); it does not establish that an overnight run occurred.`,
    '',
    `- Data provenance: ${provenance}`,
    `- Operation: ${report.operationId}`,
    `- Recorded status: ${report.status}`,
    `- Runtime duration: ${duration}`,
    `- Recorded events: ${report.eventCount}`,
    `- First event (UTC): ${report.firstEventAt ?? 'not recorded'}`,
    `- Last event (UTC): ${report.lastEventAt ?? 'not recorded'}`,
    '',
    '## Observations',
    '',
    `- Discovered tasks: ${report.discoveredTasks ?? 'not recorded'}`,
    `- Sonar issues observed: ${report.discoveredIssues ?? 'not recorded'}`,
    `- Distinct tasks started: ${report.tasks.started}`,
    `- Distinct tasks recorded as verified: ${report.tasks.verified}`,
    `- Distinct tasks recorded as failed: ${report.tasks.failed}`,
    `- Cycles claimed: ${report.cycles?.claimed ?? 0}`,
    `- Cycles completed: ${report.cycles?.completed ?? 0}`,
    `- Recovery observations: ${report.recoveries ?? 0}`,
  ];
  if (report.candidate) {
    lines.push(`- Candidate identifier: ${report.candidate.operationId}`, `- Candidate SHA-256: ${report.candidate.digest}`);
  } else {
    lines.push('- Candidate: not recorded');
  }
  if (metadata?.pendingApprovals?.length) {
    lines.push(`- Pending human approvals: ${metadata.pendingApprovals.join(', ')}`);
  }
  if (metadata?.sonar) {
    lines.push(
      `- SonarQube project: ${metadata.sonar.projectKey} (${metadata.sonar.branch})`,
      `- SonarQube quality gate: ${metadata.sonar.qualityGate ?? 'UNKNOWN'}`
    );
  }
  if (metadata?.provider) {
    lines.push(
      `- Provider usage: ${metadata.provider.name} (${metadata.provider.model}), ${metadata.provider.requestsSucceeded}/${metadata.provider.requestsAttempted} succeeded, ${metadata.provider.rateLimitedCount} rate-limited`
    );
  }
  lines.push('', '## Interpretation and next steps', '',
    '- Counts describe recorded events, not independently verified repairs or Sonar analysis; task categories may overlap.',
    '- A cycle claim does not prove execution; a completed cycle records a callback return, not worker termination or isolation.',
    '- Missing or ambiguous outcomes and retained fences require manual reconciliation. Do not apply, push or merge a candidate without separate authorization.',
    '- This report does not establish production readiness or authorize inference or an unattended run.', '');
  return lines.join('\n');
}
