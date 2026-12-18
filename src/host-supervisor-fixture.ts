import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { LocalCheckpointStore } from './checkpoints.js';

const domain = 'nightshield.host-supervisor-fixture.v1';
const cliTimeoutMs = 15_000;

/** Trusted test seam. The implementation must report only the CLI's actual exit.
 * It is not an authorization or isolation boundary. */
export type FixtureTransport = (argv: readonly string[]) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
export type FixtureResult = { state: 'observed-completion' } | { state: 'ambiguous' };

/**
 * A deliberately narrow host test, NOT a production launcher or a readiness test.
 * The caller must supply a stable operation ID and a trusted, private, durable,
 * shared checkpoint directory that is never rolled back or cleared. Every claim,
 * including a failed or partial claim, is permanent; reconcile ambiguity manually.
 *
 * Completion means only that systemd-run --wait reported success. Neither that nor
 * a timeout proves sandbox isolation, cgroup.kill/populated, absence of escaped
 * processes, daemon continuity, or actual operator authorization. In particular,
 * killing the CLI does not prove that the service stopped. No unit is stopped or
 * reset by this fixture. Never use its result as a verified termination or ready-to-run
 * status. This is not connected to any worker, inference, or workflow.
 */
export async function runHostSupervisorFixture(
  store: LocalCheckpointStore,
  input: { operationId: string; sleepSeconds: number; bubblewrap?: boolean },
  transport: FixtureTransport = systemdTransport,
): Promise<FixtureResult> {
  if (typeof input !== 'object' || input === null ||
      Object.keys(input).some(key => key !== 'operationId' && key !== 'sleepSeconds' && key !== 'bubblewrap') ||
      typeof input.operationId !== 'string' || input.operationId.length < 1 || input.operationId.length > 256 ||
      (input.bubblewrap !== undefined && typeof input.bubblewrap !== 'boolean') ||
      !Number.isInteger(input.sleepSeconds) || input.sleepSeconds < 1 || input.sleepSeconds > 5) {
    throw new RangeError('Invalid fixture input');
  }
  const key = JSON.stringify([domain, input.operationId]);
  const unit = `nightshield-fixture-${createHash('sha256').update(key).digest('hex')}.service`;
  const argv = [
    '--user', '--wait', `--unit=${unit}`,
    '--property=Delegate=yes', '--property=KillMode=control-group', '--property=ExitType=main',
    '--property=RuntimeMaxSec=10', '--property=TimeoutStopSec=2', '--property=SendSIGKILL=yes',
    ...(input.bubblewrap ? [
      '/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--clearenv', '--',
    ] : []),
    '/usr/bin/sleep', String(input.sleepSeconds),
  ];
  try {
    await store.claimHandoff(key);
    const result = await boundedTransport(transport, argv);
    return result?.code === 0 && result.signal === null ? { state: 'observed-completion' } : { state: 'ambiguous' };
  } catch {
    return { state: 'ambiguous' };
  }
}

async function boundedTransport(transport: FixtureTransport, argv: readonly string[]): Promise<{ code: number | null; signal: NodeJS.Signals | null } | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => transport(argv)),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), cliTimeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Fixed executable, arguments constructed above, no shell, no inherited environment,
// no input or captured output. Killing this CLI on timeout says nothing about its unit.
const systemdTransport: FixtureTransport = argv => new Promise((resolve, reject) => {
  const uid = process.getuid?.();
  if (uid === undefined) { reject(new Error('User identity unavailable')); return; }
  const runtime = `/run/user/${uid}`;
  const child = spawn('/usr/bin/systemd-run', [...argv], {
    shell: false,
    stdio: 'ignore',
    env: { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` },
  });
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch { /* CLI termination is not assured. */ }
    reject(new Error('CLI timed out'));
  }, cliTimeoutMs);
  child.once('error', error => { clearTimeout(timer); reject(error); });
  child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
});
