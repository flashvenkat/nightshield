import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, defineWorkflow, inputStep, outputStep, toolStep } from '@future-agi/omega-core';
import type { SentinelIssue } from './sentinel.js';
import type { CheckpointId, LocalCheckpointStore } from './checkpoints.js';

export interface RepairTask {
  projectKey: string;
  path: string;
  baseCommit: string;
  issueKeys: string[];
}

/** Group by authorized project and file, never by model-authored issue text. */
export function groupIssues(projectKey: string, baseCommit: string, issues: readonly SentinelIssue[]): RepairTask[] {
  if (!/^[a-f0-9]{40}$/.test(baseCommit) || !projectKey || projectKey.includes(':')) throw new Error('Invalid task identity');
  const groups = new Map<string, Set<string>>();
  const owners = new Map<string, string>();
  for (const issue of issues) {
    if (typeof issue.key !== 'string' || !issue.key.trim() || typeof issue.component !== 'string') throw new Error('Invalid issue identity');
    if (!issue.component.startsWith(`${projectKey}:`) || (issue.project !== undefined && issue.project !== projectKey)) throw new Error('Issue outside authorized project');
    const path = issue.component.slice(projectKey.length + 1);
    if (!path || path.startsWith('/') || path.includes('\\') || path.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('Unsafe issue path');
    if (owners.has(issue.key) && owners.get(issue.key) !== path) throw new Error('Conflicting issue location');
    owners.set(issue.key, path);
    const group = groups.get(path) ?? new Set<string>();
    group.add(issue.key);
    groups.set(path, group);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([path, keys]) => ({ projectKey, path, baseCommit, issueKeys: [...keys].sort((a, b) => a.localeCompare(b)) }));
}

/** Resume only snapshots belonging to the same operation. Handoff is permanently fenced
 * before external effects; ambiguous outcomes require manual reconciliation. */
export async function runDiscoveryWorkflow(options: {
  projectKey: string;
  baseCommit: string;
  currentCommit: () => Promise<string>;
  discover: () => Promise<SentinelIssue[]>;
  worker: (task: RepairTask) => Promise<void>;
  verify: (task: RepairTask) => Promise<void>;
  checkpoints: LocalCheckpointStore;
  operationKey: string;
  resume?: CheckpointId;
  /** Observes a failed claim; it does not authorize retry or fence removal. */
  onHandoffClaimFailure?: () => void;
}) {
  if (!options.operationKey) throw new Error('Invalid operation key');
  // Validate the identity even when resuming beyond discovery.
  groupIssues(options.projectKey, options.baseCommit, []);
  const workflowId = 'nightshield-discovery-handoff';
  const input = { input: JSON.stringify({ operationKey: options.operationKey, projectKey: options.projectKey, baseCommit: options.baseCommit }) };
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
      const issues: SentinelIssue[] = [];
      for (const task of saved) {
        if (!task || task.projectKey !== options.projectKey || task.baseCommit !== options.baseCommit || typeof task.path !== 'string' || !Array.isArray(task.issueKeys) || !task.issueKeys.every((key: unknown) => typeof key === 'string' && key.length > 0)) throw new Error('Invalid checkpoint tasks');
        for (const key of task.issueKeys) issues.push({ key, component: `${options.projectKey}:${task.path}` } as SentinelIssue);
      }
      tasks = groupIssues(options.projectKey, options.baseCommit, issues);
      if (JSON.stringify(tasks) !== JSON.stringify(saved)) throw new Error('Invalid checkpoint tasks');
    }
  }
  const registry = new ToolRegistry({ validateInput: true });
  registry.register({
    name: 'sentinel_discover', description: 'Discover and group authorized Sonar issues.', inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    async execute() {
      if (await options.currentCommit() !== options.baseCommit) throw new Error('Stale base commit');
      tasks = groupIssues(options.projectKey, options.baseCommit, await options.discover());
      return { tasks: tasks.map(task => ({ ...task })) };
    },
  });
  registry.register({
    name: 'engineer_handoff', description: 'Hand grouped tasks to the configured worker.', inputSchema: { type: 'object', properties: {}, additionalProperties: true }, mutating: true,
    async execute() {
      if (!tasks) throw new Error('Discovery did not complete');
      if (tasks.length > 0) {
        try { await options.checkpoints.claimHandoff(options.operationKey); }
        catch (error) { options.onHandoffClaimFailure?.(); throw error; }
      }
      for (const saved of tasks) {
        if (await options.currentCommit() !== options.baseCommit) throw new Error('Stale base commit');
        const task = Object.freeze({ ...saved, issueKeys: Object.freeze([...saved.issueKeys]) }) as unknown as RepairTask;
        await options.worker(task);
        if (await options.currentCommit() !== options.baseCommit) throw new Error('Stale base commit');
        await options.verify(task);
      }
      return { taskCount: tasks.length };
    },
  });
  const workflow = defineWorkflow({ id: workflowId, name: 'Sentinel to Engineer', steps: [inputStep(), toolStep('sentinel', 'sentinel_discover'), toolStep('engineer', 'engineer_handoff'), outputStep()] }).workflow;
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: registry }), journal: false, durability: 'sync', onCheckpoint: options.checkpoints.onCheckpoint });
  return checkpoint ? runner.resume(workflow, input, { checkpoint }) : runner.run(workflow, input);
}
