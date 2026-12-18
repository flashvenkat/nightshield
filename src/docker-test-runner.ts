import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { verifyOfflineDependencies, type OfflineDependencyArtifact } from './offline-dependencies.js';
import { snapshotArchive } from './snapshot-archive.js';
import { Snapshot } from './snapshot.js';
import type { IsolatedTestRunner } from './verification.js';

/**
 * Prepare a bounded, self-contained Docker input from copied bytes only. Both
 * expected hashes must be supplied by an independent authorization decision;
 * neither this function nor an image digest authorizes repository contents.
 * The archive is not an installed dependency tree and must not be executed on
 * the host. Artifact names are numeric and do not come from package paths.
 */
export function prepareDockerInput(options: Readonly<{
  snapshot: Snapshot;
  expectedSnapshotDigest: string;
  expectedLockfileSha256: string;
  artifacts: readonly OfflineDependencyArtifact[];
}>): Readonly<{ archive: () => Buffer; packageCount: number }> {
  if (!(options.snapshot instanceof Snapshot) || !/^[a-f0-9]{64}$/.test(options.expectedSnapshotDigest) ||
      options.snapshot.digest !== options.expectedSnapshotDigest || !/^[a-f0-9]{64}$/.test(options.expectedLockfileSha256)) {
    throw new Error('Independently authorized snapshot and lockfile digests required');
  }
  // Never trust an overridable files() method across multiple reads. Materialize a
  // fresh base Snapshot once and authenticate the exact bytes that are archived.
  const snapshot = Snapshot.fromUntrustedFiles(options.snapshot.files());
  if (snapshot.digest !== options.expectedSnapshotDigest) throw new Error('Authorized snapshot bytes required');
  const lock = snapshot.files().find(file => file.path === 'package-lock.json');
  if (!lock || createHash('sha256').update(lock.content).digest('hex') !== options.expectedLockfileSha256) {
    throw new Error('Authorized snapshot lockfile required');
  }
  // Bound the input before verification copies untrusted artifacts into memory.
  if (!Array.isArray(options.artifacts) || options.artifacts.length > 10_000) throw new Error('Artifact limit exceeded');
  let total = 0;
  const copies: OfflineDependencyArtifact[] = [];
  for (const artifact of options.artifacts) {
    if (!artifact) throw new Error('Invalid artifact');
    const bytes = artifact.bytes;
    const packagePath = artifact.packagePath;
    if (!(bytes instanceof Uint8Array) || typeof packagePath !== 'string') throw new Error('Invalid artifact');
    total += bytes.byteLength;
    if (total > 32 * 1024 * 1024) throw new Error('Artifact size limit exceeded');
    copies.push({ packagePath, bytes: Uint8Array.from(bytes) });
  }
  const lockText = Buffer.from(lock.content).toString('utf8');
  if (!Buffer.from(lockText, 'utf8').equals(Buffer.from(lock.content))) throw new Error('Invalid lockfile encoding');
  const verified = verifyOfflineDependencies(lockText, copies);
  const files = [
    { path: 'snapshot.tar', executable: false, content: snapshotArchive(snapshot) },
    ...verified.artifacts().map((artifact, index) => ({
      path: `dependencies/${index}.tgz`, executable: false, content: artifact.bytes,
    })),
  ];
  const archive = snapshotArchive(Snapshot.fromUntrustedFiles(files));
  return Object.freeze({ archive: () => Buffer.from(archive), packageCount: verified.packageCount });
}


export interface DockerTransport {
  invoke(args: readonly string[], options?: { input?: Buffer; timeoutMs: number; capture?: boolean; diagnostics?: boolean }): Promise<{
    exitCode: number | null; stdout: string; timedOut?: boolean; diagnostics?: string[];
  }>;
}

/** Map bounded, untrusted container output to fixed labels; never return its text. */
export function summarizeDockerDiagnostics(output: string): string[] {
  const labels = new Set<string>();
  for (const name of ['node', 'npm', 'tar', 'tsc']) {
    const missing = new RegExp(`(?:^|[\\s/:])(?:['\"])?${name}(?:['\"])?(?::|[\\s])[^\\n]{0,100}(?:not found|command not found|No such file or directory)`, 'im');
    if (missing.test(output)) labels.add(`missing-executable:${name}`);
  }
  for (const label of ['node-present', 'node-missing', 'npm-present', 'npm-missing', 'tar-present', 'tar-missing', 'tsc-link-present', 'tsc-link-missing', 'tsc-target-executable', 'tsc-target-not-executable', 'stage-cache', 'stage-install', 'stage-test']) {
    if (output.includes(`NIGHTSHIELD_DIAGNOSTIC:${label}`)) labels.add(label);
  }
  return [...labels];
}

/** Docker CLI with no inherited credentials or Docker configuration, bounded output and time. */
export class DockerCliTransport implements DockerTransport {
  async invoke(args: readonly string[], options?: { input?: Buffer; timeoutMs: number; capture?: boolean; diagnostics?: boolean }) {
    if (!options || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) throw new Error('Invalid Docker timeout');
    return new Promise<{ exitCode: number | null; stdout: string; timedOut: boolean; diagnostics?: string[] }>((resolve, reject) => {
      const child = spawn('/usr/bin/docker', [...args], {
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent' },
        stdio: ['pipe', options.capture || options.diagnostics ? 'pipe' : 'ignore', options.diagnostics ? 'pipe' : 'ignore'],
      });
      let output = '';
      let diagnosticTail = '';
      const collectDiagnostic = (chunk: Buffer) => { diagnosticTail = (diagnosticTail + chunk.toString('utf8')).slice(-65_536); };
      if (options.diagnostics) { child.stdout?.on('data', collectDiagnostic); child.stderr?.on('data', collectDiagnostic); }
      let timedOut = false;
      let overflow = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, options.timeoutMs);
      if (options.capture) child.stdout?.on('data', (chunk: Buffer) => {
        if (output.length + chunk.length > 4096) { overflow = true; child.kill('SIGKILL'); }
        else output += chunk.toString('utf8');
      });
      child.stdin?.on('error', () => { /* Early container exit closes stdin. */ });
      child.on('error', () => { clearTimeout(timer); reject(new Error('Docker CLI failed')); });
      child.on('close', (exitCode) => {
        clearTimeout(timer);
        if (overflow) reject(new Error('Docker output limit exceeded'));
        else resolve({ exitCode, stdout: output, timedOut, ...(options.diagnostics ? { diagnostics: summarizeDockerDiagnostics(diagnosticTail) } : {}) });
      });
      child.stdin?.end(options.input);
    });
  }
}

export interface DockerRunnerAuthorization {
  expectedSnapshotDigest: string;
  expectedLockfileSha256: string;
  artifacts: readonly OfflineDependencyArtifact[];
  /** Existing, private, owner-only directory on a durable local filesystem. */
  fenceDirectory: string;
}

const SCRIPT = `set -eu
umask 077
for executable in node npm tar; do
  if command -v "$executable" >/dev/null 2>&1; then printf 'NIGHTSHIELD_DIAGNOSTIC:%s-present\\n' "$executable" >&2
  else printf 'NIGHTSHIELD_DIAGNOSTIC:%s-missing\\n' "$executable" >&2; fi
done
mkdir -p /work/input /work/project /work/cache
cd /work/input
tar -xf -
cd /work/project
tar -xf /work/input/snapshot.tar
export HOME=/work npm_config_cache=/work/cache npm_config_update_notifier=false
printf 'NIGHTSHIELD_DIAGNOSTIC:stage-cache\\n' >&2
for archive in /work/input/dependencies/*.tgz; do
  [ -f "$archive" ] || continue
  npm cache add --offline --ignore-scripts "$archive" >/dev/null
done
printf 'NIGHTSHIELD_DIAGNOSTIC:stage-install\\n' >&2
npm ci --offline --no-audit --no-fund
if [ -L node_modules/.bin/tsc ]; then printf 'NIGHTSHIELD_DIAGNOSTIC:tsc-link-present\\n' >&2; else printf 'NIGHTSHIELD_DIAGNOSTIC:tsc-link-missing\\n' >&2; fi
if [ -x node_modules/.bin/tsc ]; then printf 'NIGHTSHIELD_DIAGNOSTIC:tsc-target-executable\\n' >&2; else printf 'NIGHTSHIELD_DIAGNOSTIC:tsc-target-not-executable\\n' >&2; fi
printf 'NIGHTSHIELD_DIAGNOSTIC:stage-test\\n' >&2
npm test --offline --no-audit --no-fund`;

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function cleanupFence(fence: string, root: string): void {
  try { unlinkSync(join(fence, 'container')); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  rmdirSync(fence);
  syncDirectory(root);
}

/**
 * The fence directory is a trusted private coordination root, shared by every
 * runner for this Docker daemon. A retained fence requires manual reconciliation.
 */
export class DockerTestRunner implements IsolatedTestRunner {
  readonly #image: string;
  readonly #transport: DockerTransport;
  readonly #authorization?: DockerRunnerAuthorization;

  constructor(image: string, transport: DockerTransport = new DockerCliTransport(), authorization?: DockerRunnerAuthorization) {
    if (!/^sha256:[0-9a-f]{64}$/.test(image)) throw new Error('An immutable local image SHA256 is required');
    this.#image = image;
    this.#transport = transport;
    if (authorization) {
      if (!/^[a-f0-9]{64}$/.test(authorization.expectedSnapshotDigest) ||
          !/^[a-f0-9]{64}$/.test(authorization.expectedLockfileSha256) ||
          !Array.isArray(authorization.artifacts) || typeof authorization.fenceDirectory !== 'string' ||
          !isAbsolute(authorization.fenceDirectory)) throw new Error('Invalid runner authorization');
      if (authorization.artifacts.length > 10_000) throw new Error('Artifact limit exceeded');
      let total = 0;
      const artifacts = authorization.artifacts.map(artifact => {
        if (!artifact) throw new Error('Invalid artifact');
        const packagePath = artifact.packagePath;
        const bytes = artifact.bytes;
        if (typeof packagePath !== 'string' || !(bytes instanceof Uint8Array)) throw new Error('Invalid artifact');
        total += bytes.byteLength;
        if (total > 32 * 1024 * 1024) throw new Error('Artifact size limit exceeded');
        return { packagePath, bytes: Uint8Array.from(bytes) };
      });
      this.#authorization = { ...authorization, artifacts };
    }
  }

  async run(request: Parameters<IsolatedTestRunner['run']>[0]): Promise<{ exitCode: number | null; timedOut: boolean; diagnostics?: string[] }> {
    const auth = this.#authorization;
    if (!auth) throw new Error('Docker runner unavailable: verified repository snapshot and offline dependencies are not established');
    if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0 || request.timeoutMs > 120_000) throw new Error('Invalid test timeout');
    const prepared = prepareDockerInput({ snapshot: request.snapshot, expectedSnapshotDigest: auth.expectedSnapshotDigest,
      expectedLockfileSha256: auth.expectedLockfileSha256, artifacts: auth.artifacts });
    const root = auth.fenceDirectory;
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o7777) !== 0o700 ||
        typeof process.getuid !== 'function' || stat.uid !== process.getuid()) throw new Error('Private fence directory required');
    const rootFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(rootFd);
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('Fence directory changed');
    } finally { closeSync(rootFd); }
    const fence = join(root, 'nightshield-docker.fence');
    try { mkdirSync(fence, { mode: 0o700 }); } catch { throw new Error('Docker fence exists or cannot be acquired; manual reconciliation required'); }
    const name = `nightshield-${randomBytes(16).toString('hex')}`;
    let mayHaveCreated = false;
    let removed = false;
    const deadline = Date.now() + request.timeoutMs;
    const remaining = () => Math.max(1, Math.min(10_000, deadline - Date.now()));
    let innerError: unknown;
    let hasInnerError = false;
    let runOutcome: Awaited<ReturnType<IsolatedTestRunner['run']>> | undefined;
    try {
      const marker = openSync(join(fence, 'container'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(marker, name + '\n'); fsyncSync(marker); } finally { closeSync(marker); }
      syncDirectory(fence);
      syncDirectory(root);
      const inspect = await this.#transport.invoke(['image', 'inspect', '--format', '{{json .Config.Volumes}}', this.#image], { timeoutMs: remaining(), capture: true });
      if (inspect.exitCode !== 0 || inspect.timedOut || !['null', '{}'].includes(inspect.stdout.trim())) throw new Error('Local image must have no declared volumes');
      if (Date.now() >= deadline) {
        runOutcome = { exitCode: null, timedOut: true };
      } else {
        const args = ['create', '--pull=never', '--name', name, '--interactive', '--network=none', '--user=65534:65534',
          '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256', '--memory=1g',
          '--memory-swap=1g', '--cpus=1', '--log-driver=none', '--ulimit', 'nofile=1024:1024', '--tmpfs', '/work:rw,exec,nosuid,nodev,size=512m,uid=65534,gid=65534,mode=700',
          '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m,uid=65534,gid=65534,mode=700', '--entrypoint', '/bin/sh',
          this.#image, '-c', SCRIPT];
        mayHaveCreated = true; // Even an unsuccessful or lost create response is ambiguous.
        let created: Awaited<ReturnType<DockerTransport['invoke']>>;
        try { created = await this.#transport.invoke(args, { timeoutMs: remaining(), capture: true }); }
        catch { throw new Error('Docker create ambiguous; fence retained for manual reconciliation'); }
        const id = created.stdout.trim();
        if (created.exitCode !== 0 || created.timedOut || !/^[a-f0-9]{64}$/.test(id)) throw new Error('Docker create ambiguous; fence retained for manual reconciliation');
        let startError: unknown;
        let hasStartError = false;
        try {
          const left = deadline - Date.now();
          if (left <= 0) {
            runOutcome = { exitCode: null, timedOut: true };
          } else {
            const result = await this.#transport.invoke(['start', '--attach', '--interactive', id], { input: prepared.archive(), timeoutMs: left, diagnostics: true });
            runOutcome = { exitCode: result.exitCode, timedOut: result.timedOut === true, ...(result.exitCode !== 0 && result.diagnostics?.length ? { diagnostics: result.diagnostics } : {}) };
          }
        } catch (error) {
          startError = error;
          hasStartError = true;
        }
        let result: Awaited<ReturnType<DockerTransport['invoke']>>;
        try { result = await this.#transport.invoke(['rm', '--force', id], { timeoutMs: 10_000, capture: true }); }
        catch { throw new Error('Docker removal ambiguous; fence retained for manual reconciliation'); }
        if (result.exitCode !== 0 || result.timedOut || result.stdout.trim() !== id) throw new Error('Docker removal ambiguous; fence retained for manual reconciliation');
        removed = true;
        if (hasStartError) throw startError;
      }
    } catch (error) {
      innerError = error;
      hasInnerError = true;
    }
    if (!mayHaveCreated || removed) {
      // Keep a fence on any unexpected filesystem failure; never auto-reconcile.
      cleanupFence(fence, root);
    }
    if (hasInnerError) throw innerError;
    return runOutcome!;
  }
}
