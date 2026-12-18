import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { prepareEngineerInput } from './engineer-container.js';

const MAX_ARCHIVE = 80 * 1024 * 1024;
const MAX_PROMPT = 64 * 1024;
const MAX_OUTPUT = 1024 * 1024;
const MAX_TIMEOUT = 120_000;
const CLEANUP_TIMEOUT = 10_000;
const INPUT_MAGIC = Buffer.from('NSEIN001', 'ascii');
const OUTPUT_MAGIC = Buffer.from('NSEOUT01', 'ascii');
const SOCKET_NAME = 'nightshield-provider.sock';
const SOCKET_TARGET = '/run/nightshield-provider.sock';
const FENCE_NAME = 'nightshield-docker.fence';
const byteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;

/** The caller, not the SHA-256 syntax check, must independently trust this exact local image. */
export class TrustedEngineerImage {
  readonly #digest: string;
  private constructor(digest: string) { this.#digest = digest; Object.freeze(this); }
  static fromTrustedLocalDigest(digest: string): TrustedEngineerImage {
    if (typeof digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error('Trusted immutable local image SHA256 required');
    return new TrustedEngineerImage(digest);
  }
  get digest(): string { return this.#digest; }
}

/**
 * A single-use capability, not server authentication. The trusted caller must
 * dedicate a fresh socket and its private directory to this worker, control all
 * path ancestors, and keep its independently restricted provider server alive
 * for the whole run. The socket must not be Docker or a credential-bearing IPC.
 */
export class TrustedEngineerIpc {
  readonly #path: string;
  #used = false;
  private constructor(path: string) { this.#path = path; }
  static fromTrustedWorkerSocket(path: string): TrustedEngineerIpc {
    if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path ||
        basename(path) !== SOCKET_NAME || /[,"\\\r\n\0]/.test(path)) throw new Error('Invalid worker IPC socket path');
    return new TrustedEngineerIpc(path);
  }
  /** @internal */
  claim(): string {
    if (this.#used) throw new Error('Worker IPC capability already used');
    this.#used = true;
    return this.#path;
  }
}

/** A trusted test seam. Implementations MUST enforce the supplied time and byte bounds. */
export interface EngineerDockerTransport {
  invoke(args: readonly string[], options: Readonly<{ input?: Buffer; timeoutMs: number; maxOutputBytes: number }>): Promise<{
    exitCode: number | null; stdout: Buffer; timedOut?: boolean;
  }>;
}

/** Direct local CLI only: no shell, no inherited environment/configuration, no stderr retention. */
class LocalDockerCli implements EngineerDockerTransport {
  async invoke(args: readonly string[], options: Readonly<{ input?: Buffer; timeoutMs: number; maxOutputBytes: number }>) {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 ||
        !Number.isSafeInteger(options.maxOutputBytes) || options.maxOutputBytes < 0 || options.maxOutputBytes > MAX_OUTPUT + 12) {
      throw new Error('Invalid Docker command bounds');
    }
    return new Promise<{ exitCode: number | null; stdout: Buffer; timedOut?: boolean }>((resolveResult, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn('/usr/bin/docker', [...args], {
          // No config/context/plugins and no PATH-based credential-helper discovery.
          env: { PATH: '/dev/null', HOME: '/dev/null', DOCKER_CONFIG: '/dev/null' },
          stdio: ['pipe', 'pipe', 'ignore'],
        });
      } catch { reject(new Error('Docker CLI failed')); return; }
      let settled = false;
      let size = 0;
      const chunks: Buffer[] = [];
      const kill = () => { try { child.kill('SIGKILL'); } catch { /* already gone */ } };
      const finish = (error?: Error, result?: { exitCode: number | null; stdout: Buffer; timedOut?: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdin?.destroy();
        child.stdout?.destroy();
        if (error) reject(error); else resolveResult(result!);
      };
      const timer = setTimeout(() => {
        kill();
        finish(undefined, { exitCode: null, stdout: Buffer.alloc(0), timedOut: true });
      }, options.timeoutMs);
      child.once('error', () => { kill(); finish(new Error('Docker CLI failed')); });
      child.stdout?.on('error', () => { kill(); finish(new Error('Docker CLI output failed')); });
      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > options.maxOutputBytes) { kill(); finish(new Error('Docker output limit exceeded')); }
        else chunks.push(Buffer.from(chunk));
      });
      child.stdin?.on('error', () => { kill(); finish(new Error('Docker CLI input failed')); });
      child.once('close', (exitCode) => {
        if (options.input && !child.stdin?.writableFinished) { finish(new Error('Docker CLI input incomplete')); return; }
        finish(undefined, { exitCode, stdout: Buffer.concat(chunks, size) });
      });
      child.stdin?.end(options.input);
    });
  }
}

function checkedCopy(value: Uint8Array, max: number, label: string, minimum = 0): Buffer {
  if (!(value instanceof Uint8Array)) throw new Error(`Invalid ${label}`);
  const length: number = byteLength.call(value);
  if (length < minimum || length > max) throw new Error(`Invalid ${label} size`);
  const copy = Buffer.allocUnsafe(length);
  Uint8Array.prototype.set.call(copy, value);
  return copy;
}

/**
 * Worker stream protocol v1 (all lengths uint32 big-endian, all bytes exact):
 * stdin = ASCII "NSEIN001", archive length, prompt length, path length, then
 * the prepared USTAR archive, UTF-8 prompt, and UTF-8 authorized path. The worker
 * must process the request after these exact lengths, without waiting for stdin
 * EOF (Docker may keep stdin open). stdout = ASCII "NSEOUT01", candidate length,
 * candidate bytes, followed by EOF, with no trailing bytes. stderr is discarded. A nonzero exit,
 * truncated/extra frame, overflow, or timeout is failure, never a candidate.
 * The image contract is /usr/bin/env and /opt/nightshield/engineer-worker-v1;
 * worker argv and empty environment are fixed below. Output is untrusted bytes,
 * not a filesystem update: it requires independent handoff and verification.
 */
function frameInput(prepared: ReturnType<typeof prepareEngineerInput>): Buffer {
  if (!prepared || typeof prepared.snapshotArchive !== 'function' || typeof prepared.prompt !== 'function') throw new Error('Trusted prepared input required');
  const path = prepared.authorizedPath;
  if (typeof path !== 'string' || !/^src\/[A-Za-z0-9_./-]+\.ts$/.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..') || Buffer.byteLength(path) > 100) throw new Error('Invalid authorized path');
  const archive = checkedCopy(prepared.snapshotArchive(), MAX_ARCHIVE, 'archive', 1024);
  const prompt = checkedCopy(prepared.prompt(), MAX_PROMPT, 'prompt', 1);
  const pathBytes = Buffer.from(path, 'utf8');
  const header = Buffer.alloc(20);
  INPUT_MAGIC.copy(header);
  header.writeUInt32BE(archive.length, 8);
  header.writeUInt32BE(prompt.length, 12);
  header.writeUInt32BE(pathBytes.length, 16);
  return Buffer.concat([header, archive, prompt, pathBytes]);
}

function workerOutput(stdout: Buffer): Buffer {
  if (!Buffer.isBuffer(stdout) || stdout.length < 12 || stdout.length > MAX_OUTPUT + 12 || !stdout.subarray(0, 8).equals(OUTPUT_MAGIC)) {
    throw new Error('Invalid worker output frame');
  }
  const length = stdout.readUInt32BE(8);
  if (length > MAX_OUTPUT || stdout.length !== 12 + length) throw new Error('Invalid worker output frame');
  return Buffer.from(stdout.subarray(12));
}

function privateDirectory(path: string, uid: number): void {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw new Error('Private directory required');
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) throw new Error('Private directory required');
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('Private directory changed');
  } finally { closeSync(fd); }
}

function checkSocket(path: string, uid: number): { dev: number; ino: number } {
  try {
    privateDirectory(dirname(path), uid);
    const socket = lstatSync(path);
    if (!socket.isSocket() || socket.uid !== uid || (socket.mode & 0o7777) !== 0o600) throw 0;
    return { dev: socket.dev, ino: socket.ino };
  } catch { throw new Error('Private owner-only worker IPC socket required'); }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

type DockerResult = Awaited<ReturnType<EngineerDockerTransport['invoke']>>;
function validResult(result: DockerResult, limit: number): boolean {
  return !!result && result.exitCode === 0 && result.timedOut !== true && Buffer.isBuffer(result.stdout) && result.stdout.length <= limit;
}

function validateImageInspection(result: DockerResult): void {
  if (!validResult(result, 8192)) throw new Error('Local worker image inspection failed');
  try {
    const config: unknown = JSON.parse(result.stdout.toString('utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw 0;
    const record = config as Record<string, unknown>;
    if (Object.keys(record).sort((a, b) => a.localeCompare(b)).join(',') !== 'env,volumes' ||
        !(record.env === null || (Array.isArray(record.env) && record.env.length === 0)) ||
        !(record.volumes === null || (typeof record.volumes === 'object' && !Array.isArray(record.volumes) && Object.keys(record.volumes).length === 0))) throw 0;
  } catch { throw new Error('Worker image must have no declared environment or volumes'); }
}

/**
 * Bounded lifecycle for an independently trusted, local, immutable worker image.
 * This does not authorize starting a worker, provider calls, or applying output.
 * `prepared` must be the genuine result of prepareEngineerInput using independent
 * authorization, not an untrusted structural lookalike. Image trust includes its
 * fixed protocol executable, env binary, and absence of malicious image contents.
 *
 * The fence root is a trusted owner-only durable local directory shared by EVERY
 * DockerTestRunner and worker targeting the same daemon. Its ancestors and the
 * socket's ancestors must be exclusively controlled by the caller. The local
 * daemon, /usr/bin/docker, kernel isolation, Docker default seccomp/LSM policy,
 * and UID/GID mapping must be trusted; the container's numeric UID must map to
 * the socket owner (a rootless/remapped daemon may not work). A read-only socket
 * bind still grants connection capability; the provider must enforce its own
 * request, lifetime, and billing controls. No host credential or Docker socket
 * may be used as the IPC capability. Retained fences require manual reconciliation.
 * These prerequisites are not established by mocked tests.
 */
export class EngineerDockerWorker {
  readonly #image: TrustedEngineerImage;
  readonly #ipc: TrustedEngineerIpc;
  readonly #fenceDirectory: string;
  readonly #transport: EngineerDockerTransport;

  constructor(options: Readonly<{ image: TrustedEngineerImage; ipc: TrustedEngineerIpc; fenceDirectory: string; transport?: EngineerDockerTransport }>) {
    if (!(options.image instanceof TrustedEngineerImage) || !(options.ipc instanceof TrustedEngineerIpc) ||
        typeof options.fenceDirectory !== 'string' || !isAbsolute(options.fenceDirectory) || resolve(options.fenceDirectory) !== options.fenceDirectory ||
        (options.transport !== undefined && typeof options.transport.invoke !== 'function')) throw new Error('Trusted worker authorization required');
    this.#image = options.image;
    this.#ipc = options.ipc;
    this.#fenceDirectory = options.fenceDirectory;
    this.#transport = options.transport ?? new LocalDockerCli();
  }

  /** `timeoutMs` bounds the run; confirmed cleanup has a separate 10-second bound. */
  async run(prepared: ReturnType<typeof prepareEngineerInput>, timeoutMs: number): Promise<Readonly<{ untrustedOutput: Buffer }>> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT) throw new Error('Invalid worker timeout');
    const deadline = performance.now() + timeoutMs;
    const input = frameInput(prepared); // Materialize before the first asynchronous operation.
    if (performance.now() >= deadline) throw new Error('Worker timed out');
    if (typeof process.getuid !== 'function' || typeof process.getgid !== 'function') throw new Error('Non-root worker identity required');
    const uid = process.getuid();
    const gid = process.getgid();
    if (!Number.isSafeInteger(uid) || uid <= 0 || !Number.isSafeInteger(gid) || gid <= 0) throw new Error('Non-root worker identity required');
    const socketPath = this.#ipc.claim();
    const socket = checkSocket(socketPath, uid);
    privateDirectory(this.#fenceDirectory, uid);
    if (performance.now() >= deadline) throw new Error('Worker timed out');
    const root = this.#fenceDirectory;
    const fence = join(root, FENCE_NAME);
    try { mkdirSync(fence, { mode: 0o700 }); } catch { throw new Error('Docker fence exists or cannot be acquired; manual reconciliation required'); }
    const name = `nightshield-${randomBytes(16).toString('hex')}`;
    let mayHaveCreated = false;
    let removed = false;
    const remaining = (cap: number) => Math.max(1, Math.ceil(Math.min(cap, deadline - performance.now())));
    let outerError: unknown;
    let hasOuterError = false;
    let outerResult: { untrustedOutput: Buffer } | undefined;
    try {
      const marker = openSync(join(fence, 'container'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(marker, name + '\n'); fsyncSync(marker); } finally { closeSync(marker); }
      syncDirectory(fence);
      syncDirectory(root);
      if (performance.now() >= deadline) throw new Error('Worker timed out');
      let inspection: DockerResult;
      try {
        inspection = await this.#transport.invoke(['image', 'inspect', '--format', '{"env":{{json .Config.Env}},"volumes":{{json .Config.Volumes}}}', this.#image.digest],
          { timeoutMs: remaining(10_000), maxOutputBytes: 8192 });
      } catch { throw new Error('Local worker image inspection failed'); }
      validateImageInspection(inspection);
      if (performance.now() >= deadline) throw new Error('Worker timed out');
      const currentSocket = checkSocket(socketPath, uid);
      if (socket.dev !== currentSocket.dev || socket.ino !== currentSocket.ino) throw new Error('Worker IPC socket changed');
      const args = ['create', '--pull=never', '--name', name, '--interactive', '--network=none', '--ipc=private',
        `--user=${uid}:${gid}`, '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=64',
        '--memory=512m', '--memory-swap=512m', '--cpus=1', '--log-driver=none', '--ulimit', 'nofile=256:256',
        '--no-healthcheck', '--workdir=/work', '--runtime=runc',
        '--mount', `type=bind,src=${socketPath},dst=${SOCKET_TARGET},readonly`,
        '--tmpfs', `/work:rw,noexec,nosuid,nodev,size=128m,uid=${uid},gid=${gid},mode=700`,
        '--entrypoint', '/usr/bin/env', this.#image.digest, '-i', '/opt/nightshield/engineer-worker-v1', '--stdio', '--ipc-socket', SOCKET_TARGET];
      mayHaveCreated = true; // A lost/failed create may still complete after the client exits.
      let created: DockerResult;
      try { created = await this.#transport.invoke(args, { timeoutMs: remaining(10_000), maxOutputBytes: 256 }); }
      catch { throw new Error('Docker create ambiguous; fence retained for manual reconciliation'); }
      const idText = validResult(created, 256) ? created.stdout.toString('utf8') : '';
      if (!/^[a-f0-9]{64}\n?$/.test(idText)) throw new Error('Docker create ambiguous; fence retained for manual reconciliation');
      const id = idText.endsWith('\n') ? idText.slice(0, -1) : idText;
      let startError: unknown;
      let hasStartError = false;
      let workerResult: { untrustedOutput: Buffer } | undefined;
      try {
        if (performance.now() >= deadline) throw new Error('Worker timed out');
        let result: DockerResult;
        try { result = await this.#transport.invoke(['start', '--attach', '--interactive', id], { input, timeoutMs: remaining(MAX_TIMEOUT), maxOutputBytes: MAX_OUTPUT + 12 }); }
        catch { throw new Error('Worker execution failed'); }
        if (result?.timedOut || performance.now() >= deadline) throw new Error('Worker timed out');
        if (!validResult(result, MAX_OUTPUT + 12)) throw new Error('Worker execution failed');
        workerResult = { untrustedOutput: workerOutput(result.stdout) };
      } catch (error) {
        startError = error;
        hasStartError = true;
      }
      let removal: DockerResult;
      try { removal = await this.#transport.invoke(['rm', '--force', id], { timeoutMs: CLEANUP_TIMEOUT, maxOutputBytes: 256 }); }
      catch { throw new Error('Docker removal ambiguous; fence retained for manual reconciliation'); }
      if (!validResult(removal, 256) || ![id, `${id}\n`].includes(removal.stdout.toString('utf8'))) {
        throw new Error('Docker removal ambiguous; fence retained for manual reconciliation');
      }
      removed = true;
      if (hasStartError) throw startError;
      outerResult = workerResult;
    } catch (error) {
      outerError = error;
      hasOuterError = true;
    }
    if (!mayHaveCreated || removed) {
      try { unlinkSync(join(fence, 'container')); } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError;
      }
      rmdirSync(fence);
      syncDirectory(root);
    }
    if (hasOuterError) throw outerError;
    return outerResult!;
  }
}
