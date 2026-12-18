import { LocalCheckpointStore } from './checkpoints.js';
import { terminateCgroup, validateCgroupTerminationOptions, type CgroupTerminationOptions, type CgroupTerminationResult, type CgroupTerminationTransport } from './cgroup-termination.js';

/** Maximum operation identifier length in UTF-16 code units. */
export const MAX_TERMINATION_OPERATION_ID_LENGTH = 256;
const namespace = 'nightshield.cgroup-termination-once.v1';

/**
 * Unintegrated local fence, not a supervisor, cross-host consensus, or evidence of
 * containment. The caller must independently bind the same stable operation ID to
 * exactly one authorized, never-reused cgroup identity across every attempt. This
 * function cannot verify that binding or prevent other actors issuing kills.
 *
 * All attempts must use the same trusted existing store in a private, durable,
 * shared directory whose contents are never removed, rolled back, or replaced.
 * The store/filesystem must provide the exclusive-create and fsync guarantees on
 * which claimHandoff relies. Transport and bounded options are trusted as in
 * terminateCgroup. No cgroup access or worker integration is supplied here.
 *
 * The durable claim precedes any kill. Any claim failure (including an existing
 * or partial claim) is ambiguous and requires manual reconciliation. A claim is
 * never cleared, even if no kill happened or the kill succeeded. A returned empty
 * observation applies only to this call and is not persisted for later attempts.
 */
export async function terminateCgroupOnce(
  store: LocalCheckpointStore,
  operationId: string,
  transport: CgroupTerminationTransport,
  options: CgroupTerminationOptions,
): Promise<CgroupTerminationResult> {
  if (typeof operationId !== 'string' || operationId.length === 0 || operationId.length > MAX_TERMINATION_OPERATION_ID_LENGTH) {
    throw new RangeError('invalid cgroup termination operation ID');
  }
  validateCgroupTerminationOptions(options);
  try {
    await store.claimHandoff(JSON.stringify([namespace, operationId]));
    return await terminateCgroup(transport, options);
  } catch {
    return { state: 'ambiguous' };
  }
}
