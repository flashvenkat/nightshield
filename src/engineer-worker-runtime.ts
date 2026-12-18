import type { Writable } from 'node:stream';
import type { EngineerWorkerRuntime } from './engineer-worker.js';

const WORK_DIRECTORY = '/work';
const UNAVAILABLE = 'Engineer worker runtime unavailable';

/**
 * This is deliberately NOT a native execution implementation. The worker-frame
 * contract requires execute() to settle only after *all* untrusted descendants
 * have stopped, including processes that double-fork or call setsid(). Node's
 * ChildProcess close/exit events cover the spawned child and its stdio, not all
 * such descendants. Node's supported process API also exposes no waitpid(-1)
 * with which a PID 1 worker can reap and account for adopted children.
 *
 * A process-group kill is insufficient. A namespace-wide signal is not a wait:
 * delivery is asynchronous, can fail or race forks, and process.pid === 1 alone
 * does not prove that this is a private, non-host PID namespace. In particular,
 * this module must never issue kill(-1) based on that check. The current Docker
 * contract does not provide this module with a proven namespace-kill-and-reap
 * primitive or an independently verified way to distinguish the host namespace.
 *
 * Before replacing this fail-closed implementation, the trusted image/launcher
 * must establish and enforce a dedicated Linux PID namespace with the worker as
 * PID 1, matched procfs, no untrusted peers or privilege/namespace escapes, and
 * the existing private-workdir, non-root, no-credentials, network=none and fixed
 * IPC assumptions. It also needs a trusted in-process/native reaper or equivalent
 * mechanism that can terminate the entire descendant population and *confirm*
 * quiescence and reaping, including fork races, escaped sessions, failed signals,
 * and unreapable or uninterruptible tasks. Reaping must be coordinated with
 * Node/libuv's handling of the direct child. Failure to confirm must never settle
 * execute or allow its work tree to be removed; external container reconciliation
 * may then be required. These guarantees are not supplied by test mocks.
 *
 * Only after those prerequisites are enforced should an implementation start the
 * actual startProviderBridge and execute the pinned image's absolute
 * /opt/nightshield/tirion, without a shell, using the exact supplied cwd, argv,
 * replacement environment, time/output limits and abort signal, with stderr
 * discarded. Neither the bridge nor the executable is started here. No caller
 * flag, PID, environment variable, or test injection can enable execution.
 */
export function createEngineerWorkerRuntime(): EngineerWorkerRuntime {
  return Object.freeze({
    workDirectory: WORK_DIRECTORY,
    async startBridge() { throw new Error(UNAVAILABLE); },
    async execute() { throw new Error(UNAVAILABLE); },
  });
}

/**
 * Explicit stdio entrypoint for the image wrapper. This unavailable version
 * rejects every invocation immediately, without reading stdin or writing stdout;
 * it emits only a fixed diagnostic and returns a nonzero status. It deliberately
 * cannot be enabled by pretending that PID, namespace, network, or argv checks
 * passed. An image wrapper calling this function must use its return as exit code.
 */
export function runEngineerWorkerStdio(stderr: Writable = process.stderr): number {
  try {
    stderr.once('error', () => {});
    stderr.write('Engineer worker failed\n');
  } catch { /* failure reporting must not expose exception details */ }
  return 1;
}

// Node >=22.18 supplies import.meta.main. Unlike an argv/path comparison, it
// remains false on import even if the importing process changes its argv.
if ((import.meta as ImportMeta & { readonly main?: boolean }).main === true) {
  process.exitCode = runEngineerWorkerStdio();
}
