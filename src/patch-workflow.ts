import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { runReportedWorkflow } from './reported-workflow.js';
import { applyStructuredPatch } from './structured-patch.js';
import { Snapshot } from './snapshot.js';
import { validateSnapshotAgainstCommit, type IsolatedTestRunner } from './verification.js';
import type { CheckpointId, LocalCheckpointStore } from './checkpoints.js';
import type { SentinelIssue } from './sentinel.js';
import type { RepairTask } from './workflow.js';
import { CandidateStore } from './candidate-store.js';
import { appendExecutionEvent } from './execution-report.js';

/** A caller-supplied simulation, not an isolation boundary or proof of no network. */
export interface SimulatedPatchProvider {
  readonly kind: 'simulation';
  propose(request: Readonly<{ task: RepairTask; base: Snapshot }>): Promise<unknown>;
}

/** Trusted in-process deterministic code, not an AI model or an isolation boundary. */
export interface DeterministicPatchProvider {
  readonly kind: 'deterministic';
  propose(request: Readonly<{ task: RepairTask; base: Snapshot }>): Promise<unknown>;
}

/**
 * Patch-only workflow. The caller must independently authorize the exact commit,
 * digest and path, and supply trusted in-process provider/discovery callbacks and
 * a runner satisfying IsolatedTestRunner's isolation contract. A label cannot prevent
 * a malicious callback from using the network, modifying files or accessing secrets.
 * The caller must exclusively control the repository, checkpoint and log directories;
 * commit checks do not detect concurrent writers or ABA changes. No changes are
 * written to the source tree by this orchestrator. A successful result is an in-memory
 * candidate, not permission to deploy it. An optional candidate store durably saves
 * verified bytes before success and records the recovery digest in the execution log.
 * A crash between publication and logging requires manual reconciliation.
 */
export async function runPatchWorkflow(options: {
  repository: string;
  projectKey: string;
  baseCommit: string;
  base: Snapshot;
  baseDigest: string;
  authorizedPath: string;
  operationKey: string;
  checkpoints: LocalCheckpointStore;
  resume?: CheckpointId;
  logPath: string;
  reportId: string;
  discover: () => Promise<SentinelIssue[]>;
  provider: SimulatedPatchProvider | DeterministicPatchProvider;
  runner: IsolatedTestRunner;
  candidateStore?: CandidateStore;
}) {
  const { repository, baseCommit, baseDigest, authorizedPath } = options;
  if (!options.provider || !['simulation', 'deterministic'].includes(options.provider.kind) || typeof options.provider.propose !== 'function') throw new Error('Trusted patch provider required');
  if (!options.runner || typeof options.runner.run !== 'function') throw new Error('Isolated runner required');
  if (!options.operationKey) throw new Error('Invalid operation key');
  if (!(options.base instanceof Snapshot) || !/^[a-f0-9]{64}$/.test(baseDigest) || options.base.digest !== baseDigest) throw new Error('Trusted snapshot digest mismatch');
  const base = new Snapshot(options.base.files(), baseDigest);
  if (!/^src\/[A-Za-z0-9_./-]+\.ts$/.test(authorizedPath) || authorizedPath.split('/').some(part => !part || part === '.' || part === '..') || !base.files().some(file => file.path === authorizedPath)) throw new Error('Invalid authorized path');
  validateSnapshotAgainstCommit(repository, '', base, baseCommit);
  const currentCommit = async () => {
    try {
      const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
      const git = (args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repository, encoding: 'utf8', timeout: 10_000, maxBuffer: 1_000_000, env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      if (realpathSync(git(['rev-parse', '--show-toplevel'])) !== realpathSync(repository)) throw new Error();
      return git(['rev-parse', '--verify', 'HEAD^{commit}']);
    } catch { throw new Error('Git baseline check failed'); }
  };
  // Bind native checkpoint identity to all independently authorized inputs.
  const operationKey = createHash('sha256').update(JSON.stringify([options.operationKey, baseDigest, authorizedPath])).digest('hex');
  let pending: Snapshot | undefined;
  let verified: Snapshot | undefined;
  const result = await runReportedWorkflow({
    projectKey: options.projectKey, baseCommit, operationKey, currentCommit,
    checkpoints: options.checkpoints, resume: options.resume, logPath: options.logPath, reportId: options.reportId,
    discover: async () => {
      const issues = await options.discover();
      if (issues.some(issue => issue.component !== `${options.projectKey}:${authorizedPath}`)) throw new Error('Discovery outside authorized target');
      return issues;
    },
    worker: async task => {
      if (task.path !== authorizedPath) throw new Error('Task outside authorized target');
      const patch = await options.provider.propose({ task, base });
      pending = applyStructuredPatch(base, baseDigest, authorizedPath, patch);
      validateSnapshotAgainstCommit(repository, authorizedPath, pending, baseCommit);
    },
    verify: async task => {
      if (task.path !== authorizedPath || !pending) throw new Error('Missing authorized candidate');
      const outcome = await options.runner.run({ snapshot: pending, timeoutMs: 120_000 });
      if (!outcome || outcome.exitCode !== 0 || outcome.timedOut !== false) throw new Error('Functional tests failed');
      if (await currentCommit() !== baseCommit) throw new Error('Stale base commit');
      // Publish before reporting success. An ambiguous save requires reconciliation;
      // the operation claim prevents automatically repeating the provider handoff.
      if (options.candidateStore) {
        await options.candidateStore.save(operationKey, pending, pending.digest);
        await appendExecutionEvent(options.logPath, { version: 1, operationId: options.reportId, timestamp: new Date().toISOString(),
          type: 'candidate_stored', candidateId: operationKey, digest: pending.digest });
      }
      verified = pending;
      pending = undefined;
    },
  });
  // Never expose an unverified candidate, including when Omega reports failure.
  const candidate = result.workflow.status === 'succeeded' ? verified : undefined;
  return { ...result, candidate, candidateRecord: candidate && options.candidateStore ? { operationId: operationKey, digest: candidate.digest } : undefined, providerMode: options.provider.kind };
}
