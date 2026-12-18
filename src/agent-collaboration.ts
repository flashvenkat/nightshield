import { createHash } from 'node:crypto';
import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, defineWorkflow, inputStep, outputStep, toolStep } from '@future-agi/omega-core';
import type { CheckpointId, LocalCheckpointStore } from './checkpoints.js';
import { launchTirionSecurely } from './engineer.js';
import type { FreeLLMAPIAdapter } from './freellmapi-adapter.js';
import type { LocalOllamaRelay } from './local-ollama-relay.js';
import { renderEvidenceDashboardEvents, type DashboardMetadata } from './evidence-dashboard.js';
import { appendExecutionEvent, createMorningReport, readExecutionLog, type MorningReport } from './execution-report.js';
import { renderMorningHandoverEvents } from './morning-handover.js';
import type { SecureEngineerLauncher } from './repair-orchestrator.js';
import type { SentinelIssue } from './sentinel.js';
import { bracketSonarObservation } from './sonar-analysis-provenance.js';
import { verifyFunctionalTests, type IsolatedTestRunner } from './verification.js';
import { groupIssues, type RepairTask } from './workflow.js';
import { createWorktree, type IsolatedWorktree } from './worktree.js';

export interface AgentCollaborationOptions {
  projectKey: string;
  branch?: string;
  baseCommit: string;
  operationKey: string;
  logPath: string;
  repository: string;
  worktreeParent: string;
  checkpoints: LocalCheckpointStore;
  resume?: CheckpointId;
  currentCommit: () => Promise<string>;
  discover: () => Promise<SentinelIssue[]>;
  analysisReader?: Parameters<typeof bracketSonarObservation>[0];
  runner: IsolatedTestRunner;
  /** Must be a genuine Tirion/AI launcher; defaults to fail-closed launchTirionSecurely. */
  launcher?: SecureEngineerLauncher;
  /** Optional LocalOllamaRelay for Omega Sentinel triage (primary local zero-cost provider). */
  ollamaRelay?: LocalOllamaRelay;
  /** Optional FreeLLMAPIAdapter for Omega Sentinel triage (optional fallback only). */
  adapter?: FreeLLMAPIAdapter;
  dashboardMetadata?: DashboardMetadata;
}

export interface CollaboratingCandidate {
  readonly task: Readonly<RepairTask>;
  readonly worktree: string;
  verified: boolean;
}

export interface AgentCollaborationResult {
  workflow: Awaited<ReturnType<AgentWorkflowRunner['run']>>;
  report: MorningReport;
  handover: string;
  dashboard: string;
  retained: readonly CollaboratingCandidate[];
}

const SEVERITY_RANK: Record<string, number> = {
  BLOCKER: 0,
  CRITICAL: 1,
  MAJOR: 2,
  MINOR: 3,
  INFO: 4,
  UNKNOWN: 5,
};

function taskDigest(task: RepairTask): string {
  return createHash('sha256')
    .update(JSON.stringify([task.projectKey, task.baseCommit, task.path, task.issueKeys]))
    .digest('hex');
}

function prioritizeIssues(projectKey: string, issues: readonly SentinelIssue[]) {
  return [...issues]
    .map(issue => {
      const severity = issue.severity && Object.hasOwn(SEVERITY_RANK, issue.severity) ? issue.severity : 'UNKNOWN';
      const path = issue.component.startsWith(`${projectKey}:`) ? issue.component.slice(projectKey.length + 1) : issue.component;
      return { key: issue.key, rule: issue.rule, path, severity, ...(issue.line ? { line: issue.line } : {}) };
    })
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.key.localeCompare(b.key));
}

/**
 * Genuine 4-agent Omega collaboration workflow:
 * Sentinel -> Engineer (Tirion) -> Verification -> Reporter.
 *
 * Uses @future-agi/omega-core's AgentWorkflowRunner with durable checkpoints,
 * permanent handoff claims, isolated worktrees, and fail-closed launcher defaults.
 */
export async function runAgentCollaboration(options: AgentCollaborationOptions): Promise<AgentCollaborationResult> {
  if (!options.operationKey) throw new Error('Invalid operation key');
  if (!options.runner || typeof options.runner.run !== 'function') throw new Error('Isolated runner required');
  groupIssues(options.projectKey, options.baseCommit, []);

  const launcher = options.launcher ?? { launch: async () => launchTirionSecurely() };
  if (typeof launcher.launch !== 'function') throw new Error('Secure launcher required');

  const workflowId = 'nightshield-agent-collaboration';
  const input = {
    input: JSON.stringify({
      operationKey: options.operationKey,
      projectKey: options.projectKey,
      baseCommit: options.baseCommit,
    }),
  };

  let tasks: RepairTask[] | undefined;
  let checkpoint;
  if (options.resume) {
    if (options.resume.workflowId !== workflowId) throw new Error('Wrong workflow checkpoint');
    checkpoint = await options.checkpoints.load(options.resume);
    if (!checkpoint) throw new Error('Checkpoint not found');
    if (checkpoint.state.input !== input.input) throw new Error('Checkpoint identity mismatch');
    if (checkpoint.completedNodeIds.includes('sentinel')) {
      const nodes = checkpoint.state.nodes as Record<string, any> | undefined;
      const saved = nodes?.sentinel?.content?.tasks;
      if (!Array.isArray(saved)) throw new Error('Checkpoint missing discovery tasks');
      const reconstructed: SentinelIssue[] = [];
      for (const task of saved) {
        if (!task || task.projectKey !== options.projectKey || task.baseCommit !== options.baseCommit ||
            typeof task.path !== 'string' || !Array.isArray(task.issueKeys) ||
            !task.issueKeys.every((key: unknown) => typeof key === 'string' && key.length > 0)) {
          throw new Error('Invalid checkpoint tasks');
        }
        for (const key of task.issueKeys) {
          reconstructed.push({ key, component: `${options.projectKey}:${task.path}` } as SentinelIssue);
        }
      }
      tasks = groupIssues(options.projectKey, options.baseCommit, reconstructed);
      if (JSON.stringify(tasks) !== JSON.stringify(saved)) throw new Error('Invalid checkpoint tasks');
    }
  }

  const retained: CollaboratingCandidate[] = [];
  const activeTrees = new Map<RepairTask, IsolatedWorktree>();
  let workerEntered = false;
  let handoffClaimFailed = false;
  let terminalLogged = false;
  let stepError: unknown;

  const removeIfClean = (task: RepairTask) => {
    const tree = activeTrees.get(task);
    if (!tree) return;
    try {
      tree.cleanup();
      const idx = retained.findIndex(item => item.task === task);
      if (idx >= 0) retained.splice(idx, 1);
    } catch {
      /* Dirty or ambiguous worktrees must be retained for reconciliation. */
    }
    activeTrees.delete(task);
  };

  const record = async (event: Parameters<typeof appendExecutionEvent>[1]) => {
    await appendExecutionEvent(options.logPath, event);
  };
  const nowIso = () => new Date().toISOString();

  if (!options.resume) {
    try {
      const existing = await readExecutionLog(options.logPath);
      if (existing.some(event => event.operationId === options.operationKey)) {
        throw new Error('Operation already recorded; reconciliation required');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err instanceof Error && err.message.includes('reconciliation required')
          ? err
          : new Error('Log unavailable or operation already recorded; reconciliation required');
      }
    }
  }

  await record({ version: 1, operationId: options.operationKey, timestamp: nowIso(), type: 'run_started' });

  const registry = new ToolRegistry({ validateInput: true });

  // 1. Sentinel: discover & prioritize authorized repository issues
  registry.register({
    name: 'sentinel_discover',
    description: 'Sentinel discovers and prioritizes authorized repository issues.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    async execute() {
      if (await options.currentCommit() !== options.baseCommit) throw new Error('Stale base commit');
      const issues = options.analysisReader
        ? await bracketSonarObservation(
            options.analysisReader,
            { project: options.projectKey, branch: options.branch ?? 'main', revision: options.baseCommit },
            () => options.discover()
          )
        : await options.discover();
      const prioritized = prioritizeIssues(options.projectKey, issues);
      tasks = groupIssues(options.projectKey, options.baseCommit, issues);
      if (options.ollamaRelay && prioritized.length > 0) {
        const ollamaPayload = Buffer.from(JSON.stringify({
          model: 'qwen2.5-coder:7b-instruct-q4_K_M',
          stream: false,
          messages: [
            { role: 'system', content: 'You are NightShield Sentinel. Briefly confirm the top-priority issue key and file.' },
            { role: 'user', content: JSON.stringify(prioritized.slice(0, 5)) },
          ],
        }));
        await options.ollamaRelay.relay('POST', '/api/chat', ollamaPayload);
      } else if (options.adapter && prioritized.length > 0) {
        const payload = new TextEncoder().encode(JSON.stringify({
          model: options.adapter.model,
          max_tokens: 128,
          messages: [
            { role: 'system', content: 'You are NightShield Sentinel. Briefly confirm the top-priority issue key and file.' },
            { role: 'user', content: JSON.stringify(prioritized.slice(0, 5)) },
          ],
        }));
        const reply = await options.adapter.relay('POST', '/v1/chat/completions', payload);
        if (reply.status === 429) {
          throw new Error(`FreeLLMAPI rate limited during Sentinel triage (cooldown ${reply.retryAfterMs ?? 0}ms)`);
        }
        if (reply.status < 200 || reply.status >= 300) {
          throw new Error(`FreeLLMAPI error during Sentinel triage: HTTP ${reply.status}`);
        }
      }
      await record({ version: 1, operationId: options.operationKey, timestamp: nowIso(), type: 'issue_discovery_completed', issueCount: prioritized.length });
      await record({ version: 1, operationId: options.operationKey, timestamp: nowIso(), type: 'discovery_completed', taskCount: tasks.length });
      return { issueCount: prioritized.length, prioritizedCount: prioritized.length, tasks: tasks.map(t => ({ ...t })) };
    },
  });

  // 2. Engineer: invoke genuine Tirion code remediation in isolated worktrees
  registry.register({
    name: 'engineer_remediate',
    description: 'Engineer receives structured tasks and invokes Tirion remediation.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    mutating: true,
    async execute() {
      if (!tasks) throw new Error('Sentinel discovery did not complete');
      if (tasks.length > 0) {
        try {
          await options.checkpoints.claimHandoff(options.operationKey);
        } catch (error) {
          handoffClaimFailed = true;
          throw error;
        }
      }
      for (const saved of tasks) {
        if (await options.currentCommit() !== options.baseCommit) throw new Error('Stale base commit');
        const task = Object.freeze({ ...saved, issueKeys: Object.freeze([...saved.issueKeys]) }) as unknown as RepairTask;
        const id = taskDigest(task);
        await record({ version: 1, operationId: options.operationKey, timestamp: nowIso(), type: 'task_started', taskId: id });
        workerEntered = true;
        const tree = createWorktree(options.repository, options.worktreeParent, task.baseCommit);
        activeTrees.set(task, tree);
        retained.push({ task, worktree: tree.path, verified: false });
        try {
          await launcher.launch({ task, worktree: tree.path });
        } catch (error) {
          stepError = error;
          removeIfClean(task);
          await record({ version: 1, operationId: options.operationKey, timestamp: nowIso(), type: 'task_failed', taskId: id });
          throw error;
        }
      }
      return { candidateCount: retained.length };
    },
  });

  // 3. Verification: independently validate candidate changes and test results
  registry.register({
    name: 'verification_validate',
    description: 'Verification independently validates candidate changes and functional tests.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    async execute() {
      let verifiedCount = 0;
      for (const candidate of retained) {
        const id = taskDigest(candidate.task);
        try {
          await verifyFunctionalTests(candidate.worktree, candidate.task.path, candidate.task.baseCommit, options.runner);
          if (await options.currentCommit() !== candidate.task.baseCommit) throw new Error('Stale base commit');
          candidate.verified = true;
          verifiedCount++;
          await record({ version: 1, operationId: options.operationKey, timestamp: nowIso(), type: 'task_verified', taskId: id });
        } catch (error) {
          stepError = error;
          removeIfClean(candidate.task);
          await record({ version: 1, operationId: options.operationKey, timestamp: nowIso(), type: 'task_failed', taskId: id });
          throw error;
        }
      }
      return { verifiedCount };
    },
  });

  // 4. Reporter: produce structured morning report, handover, and dashboard
  let reporterSummary: { report: MorningReport; handover: string; dashboard: string } | undefined;
  registry.register({
    name: 'reporter_summarize',
    description: 'Reporter produces structured morning report and dashboard from validated events.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    async execute() {
      await record({ version: 1, operationId: options.operationKey, timestamp: nowIso(), type: 'run_completed' });
      const events = await readExecutionLog(options.logPath);
      const report = createMorningReport(options.operationKey, events);
      const handover = renderMorningHandoverEvents(options.operationKey, events, options.dashboardMetadata);
      const dashboard = renderEvidenceDashboardEvents(options.operationKey, events, options.dashboardMetadata);
      reporterSummary = { report, handover, dashboard };
      return { status: report.status, eventCount: report.eventCount, verified: report.tasks.verified };
    },
  });

  const workflow = defineWorkflow({
    id: workflowId,
    name: 'Sentinel -> Engineer -> Verification -> Reporter',
    steps: [
      inputStep(),
      toolStep('sentinel', 'sentinel_discover'),
      toolStep('engineer', 'engineer_remediate'),
      toolStep('verification', 'verification_validate'),
      toolStep('reporter', 'reporter_summarize'),
      outputStep(),
    ],
  }).workflow;

  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools: registry }),
    journal: false,
    durability: 'sync',
    onCheckpoint: options.checkpoints.onCheckpoint,
  });

  try {
    const workflowResult = checkpoint
      ? await runner.resume(workflow, input, { checkpoint })
      : await runner.run(workflow, input);

    if (workflowResult.status !== 'succeeded' || !reporterSummary) {
      terminalLogged = true;
      await record({
        version: 1,
        operationId: options.operationKey,
        timestamp: nowIso(),
        type: workerEntered || handoffClaimFailed ? 'reconciliation_required' : 'run_failed',
      });
      if (stepError instanceof Error) throw stepError;
      throw new Error(`Collaboration workflow did not succeed: ${workflowResult.status}`);
    }

    return {
      workflow: workflowResult,
      report: reporterSummary.report,
      handover: reporterSummary.handover,
      dashboard: reporterSummary.dashboard,
      retained,
    };
  } catch (error) {
    if (!terminalLogged) {
      try {
        await record({
          version: 1,
          operationId: options.operationKey,
          timestamp: nowIso(),
          type: workerEntered || handoffClaimFailed ? 'reconciliation_required' : 'run_failed',
        });
      } catch {
        /* Best-effort reconciliation log; preserve original error. */
      }
    }
    throw error;
  }
}
