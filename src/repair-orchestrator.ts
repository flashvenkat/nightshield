import { launchTirionSecurely } from './engineer.js';
import { runDiscoveryWorkflow, type RepairTask } from './workflow.js';
import { createWorktree, type IsolatedWorktree } from './worktree.js';
import { verifyFunctionalTests, type IsolatedTestRunner } from './verification.js';
import type { SentinelIssue } from './sentinel.js';
import type { CheckpointId, LocalCheckpointStore } from './checkpoints.js';

/** An explicit trust boundary, not a security assertion. Implementations must isolate
 * credentials, filesystem and network and enforce the provider's zero-paid quota.
 * The default implementation deliberately fails closed. Never use a command profile
 * or an ordinary Omega sandbox as a production implementation of this interface. */
export interface SecureEngineerLauncher {
  launch(request: Readonly<{ task: Readonly<RepairTask>; worktree: string }>): Promise<void>;
}

export interface RetainedCandidate {
  readonly task: Readonly<RepairTask>;
  readonly worktree: string;
  readonly verified: boolean;
}

/** Connect the native durable Omega handoff to isolated worktrees and snapshot tests.
 * The caller must exclusively control repository/worktree files during the operation,
 * supply an independently authorized isolated runner, and reconcile every retained
 * worktree. No merge, cleanup of dirty candidates, or authorization is performed here.
 * Supplying a launcher or test runner substitutes a trusted isolation boundary; it
 * cannot establish that boundary's security. */
export async function runRepairOrchestration(options: {
  projectKey: string;
  baseCommit: string;
  operationKey: string;
  repository: string;
  worktreeParent: string;
  currentCommit: () => Promise<string>;
  discover: () => Promise<SentinelIssue[]>;
  checkpoints: LocalCheckpointStore;
  resume?: CheckpointId;
  runner: IsolatedTestRunner;
  launcher?: SecureEngineerLauncher;
}): Promise<{ workflow: Awaited<ReturnType<typeof runDiscoveryWorkflow>>; retained: readonly RetainedCandidate[] }> {
  if (!options.runner || typeof options.runner.run !== 'function') throw new Error('Isolated runner required');
  const launcher = options.launcher ?? { launch: async () => launchTirionSecurely() };
  if (typeof launcher.launch !== 'function') throw new Error('Secure launcher required');
  const retained: Array<{ task: Readonly<RepairTask>; worktree: string; verified: boolean }> = [];
  let active: { tree: IsolatedWorktree; candidate: (typeof retained)[number] } | undefined;
  const removeIfClean = () => {
    if (!active) return;
    try {
      active.tree.cleanup();
      retained.splice(retained.indexOf(active.candidate), 1);
    } catch { /* Dirty or ambiguous worktrees must be retained for reconciliation. */ }
    active = undefined;
  };
  const workflow = await runDiscoveryWorkflow({
    projectKey: options.projectKey, baseCommit: options.baseCommit, operationKey: options.operationKey,
    checkpoints: options.checkpoints, resume: options.resume, currentCommit: options.currentCommit, discover: options.discover,
    worker: async task => {
      const tree = createWorktree(options.repository, options.worktreeParent, task.baseCommit);
      const candidate = { task, worktree: tree.path, verified: false };
      retained.push(candidate);
      active = { tree, candidate };
      try { await launcher.launch({ task, worktree: tree.path }); }
      catch (error) { removeIfClean(); throw error; }
    },
    verify: async task => {
      if (!active || active.candidate.task !== task) throw new Error('Missing worktree handoff');
      try {
        await verifyFunctionalTests(active.tree.path, task.path, task.baseCommit, options.runner);
        if (await options.currentCommit() !== task.baseCommit) throw new Error('Stale base commit');
        active.candidate.verified = true;
        active = undefined; // A verified dirty worktree is retained for review, not applied.
      } catch (error) { removeIfClean(); throw error; }
    },
  });
  // A freshness failure between worker and verification still retains dirty work.
  removeIfClean();
  return { workflow, retained };
}
