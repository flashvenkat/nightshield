import { collectRetainedCandidate } from './retained-collector.js';
import { Snapshot } from './snapshot.js';
import { validateSnapshotAgainstCommit, type IsolatedTestRunner } from './verification.js';
import { handoffWorkerCandidate } from './worker-candidate.js';

export type RetainedHandoffAuthorization = Readonly<{
  base: Snapshot;
  baseDigest: string;
  authorizedPath: string;
  repository: string;
  baselineCommit: string;
  runner: IsolatedTestRunner;
}>;

/**
 * Verify untrusted collected bytes against an independently authorized base and
 * immutable Git commit, then test that exact snapshot via a trusted isolated runner.
 * The repository and commit object store must be trusted and stable throughout;
 * baseDigest, baselineCommit, path and runner are independently authorized inputs.
 * The runner is a trust boundary, not an isolation implementation. This returns
 * no live-apply or readiness authorization and does not establish quiescence.
 * The caller is responsible for the runner's own snapshot/dependency authorization.
 */
export async function verifyRetainedCandidate(options: RetainedHandoffAuthorization, candidate: Uint8Array): Promise<Snapshot> {
  if (!options || !options.runner || typeof options.runner.run !== 'function') throw new Error('Isolated runner required');
  const { base, baseDigest, authorizedPath, repository, baselineCommit, runner } = options;
  // Authenticate one materialization, never an overridable digest or a second files() call.
  const authenticated = new Snapshot(base.files(), baseDigest);
  // No path is allowed to differ in the authorized base. The empty path cannot be
  // a Snapshot path and thus makes the baseline comparison exact.
  validateSnapshotAgainstCommit(repository, '', authenticated, baselineCommit);
  const snapshot = handoffWorkerCandidate(authenticated, baseDigest, authorizedPath, candidate);
  validateSnapshotAgainstCommit(repository, authorizedPath, snapshot, baselineCommit);
  const result = await runner.run({ snapshot, timeoutMs: 120_000 });
  if (!result || result.exitCode !== 0 || result.timedOut !== false) throw new Error('Functional tests failed');
  return snapshot;
}

/**
 * Collect from a caller-owned Linux directory fd, then perform the same handoff.
 * The caller must independently establish exclusive control and irreversible
 * writer termination, as required by collectRetainedCandidate. File checks and
 * mock transports do not prove those conditions. The fd remains caller-owned.
 */
export async function collectAndVerifyRetainedCandidate(options: RetainedHandoffAuthorization & Readonly<{
  rootFd: number;
  expectedUid: number;
}>): Promise<Snapshot> {
  const { rootFd, expectedUid, base, baseDigest, authorizedPath, repository, baselineCommit, runner } = options;
  const candidate = collectRetainedCandidate(rootFd, authorizedPath, expectedUid);
  return verifyRetainedCandidate({ base, baseDigest, authorizedPath, repository, baselineCommit, runner }, candidate);
}
