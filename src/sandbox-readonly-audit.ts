import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, defineWorkflow, inputStep, outputStep, toolStep } from '@future-agi/omega-core';
import { LocalCheckpointStore } from './checkpoints.js';
import { runLoggedOvernight } from './logged-overnight.js';
import { SandboxAnalysisReader } from './sandbox-analysis-reader.js';
import { bracketSonarObservation } from './sonar-analysis-provenance.js';
import { SandboxIssueReader } from './sandbox-issue-reader.js';
import { Sentinel } from './sentinel.js';
import { appendExecutionEvent } from './execution-report.js';

const project = 'flashvenkat_nightshield-sandbox';
const revision = 'b18404e90319f579c76bfff74a158b462218623b';

/**
 * A single read-only Omega audit of the historical sandbox-main baseline. This is
 * not a repair, agent collaboration, live worker, six-hour run, or permission to
 * use a model. It intentionally fails if main's latest Sonar revision has changed.
 * The store and existing log must be private, durable, shared and serialized;
 * their paths and filesystem are trusted. Permanent claims are never cleared.
 * The result is an observation using platform TLS/DNS, not authorization or a
 * guarantee against history rollback. It searches open/confirmed issues but does
 * not query the quality gate. Issue messages are never copied into the handoff.
 */
export async function runSandboxReadonlyAudit(options: {
  runId: string;
  operationId: string;
  logPath: string;
  store: LocalCheckpointStore;
  signal?: AbortSignal;
}) {
  const reader = new SandboxAnalysisReader();
  let discovered: number | undefined;
  const registry = new ToolRegistry({ validateInput: true });
  registry.register({
    name: 'sandbox_analysis_audit',
    description: 'Check the historical authorized sandbox-main analysis baseline.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    async execute() {
      const issues = await bracketSonarObservation({ read: (p, b) => reader.read(p, b, options.signal) }, { project, branch: 'main', revision }, async () => {
        options.signal?.throwIfAborted();
        return new Sentinel(new SandboxIssueReader(options.signal), project).discover();
      });
      options.signal?.throwIfAborted();
      const rank: Record<string, number> = { BLOCKER: 0, CRITICAL: 1, MAJOR: 2, MINOR: 3, INFO: 4, UNKNOWN: 5 };
      const prioritized = issues.map(issue => {
        const path = issue.component.slice(project.length + 1);
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(issue.key) || !/^[A-Za-z0-9:_-]{1,100}$/.test(issue.rule) ||
            !/^[A-Za-z0-9_./-]{1,200}$/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Unsupported issue identity');
        const severity = issue.severity && Object.hasOwn(rank, issue.severity) ? issue.severity : 'UNKNOWN';
        return { key: issue.key, rule: issue.rule, path, severity, ...(issue.line ? { line: issue.line } : {}) };
      }).sort((a, b) => rank[a.severity] - rank[b.severity] || a.key.localeCompare(b.key));
      discovered = prioritized.length;
      return { matched: true, issues: prioritized };
    },
  });
  const workflow = defineWorkflow({ id: 'nightshield-sandbox-readonly-audit', name: 'Sandbox read-only analysis audit', steps: [inputStep(), toolStep('analysis', 'sandbox_analysis_audit'), outputStep()] }).workflow;
  return runLoggedOvernight({
    ...options,
    durationMs: 60_000,
    intervalMs: 0,
    maxCycles: 1,
    clock: () => Math.floor(performance.now()),
    timestamp: () => new Date().toISOString(),
    wait: async () => { throw new Error('Unexpected wait'); },
    task: async () => {
      const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: registry }), journal: false, durability: 'sync', onCheckpoint: options.store.onCheckpoint });
      const result = await runner.run(workflow, { input: JSON.stringify({ project, branch: 'main', revision }) });
      if (result.status !== 'succeeded' || discovered === undefined) throw new Error('Audit failed');
      options.signal?.throwIfAborted();
      await appendExecutionEvent(options.logPath, { version: 1, operationId: options.operationId, timestamp: new Date().toISOString(), type: 'issue_discovery_completed', issueCount: discovered });
    },
  });
}
