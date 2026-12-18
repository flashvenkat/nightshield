import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

const FENCE = 'nightshield-docker.fence'; // Shared with the existing Docker runners.
const JOURNAL = 'retained-workspace.json';
const MAX_INPUT = 80 * 1024 * 1024;
const MAX_OUTPUT = 1024 * 1024;
const MAX_TIME = 120_000;
const COMMAND_TIME = 10_000;
const WORKER_ID = '65534:65534';
const VOLUME_OPTIONS = 'size=134217728,nr_inodes=8192,uid=65534,gid=65534,mode=0700,noexec,nosuid,nodev';
const INSPECT_IMAGE = '{"id":{{json .Id}},"env":{{json .Config.Env}},"volumes":{{json .Config.Volumes}}}';
const INSPECT_VOLUME = '{"name":{{json .Name}},"driver":{{json .Driver}},"options":{{json .Options}},"labels":{{json .Labels}}}';
const INSPECT_CONTAINER = '{"id":{{json .Id}},"status":{{json .State.Status}},"running":{{json .State.Running}},"paused":{{json .State.Paused}},"restarting":{{json .State.Restarting}},"dead":{{json .State.Dead}},"pid":{{json .State.Pid}},"exitCode":{{json .State.ExitCode}},"oom":{{json .State.OOMKilled}},"error":{{json .State.Error}},"startedAt":{{json .State.StartedAt}},"restartCount":{{json .RestartCount}}}';
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;

/** Independently trusted *local image IDs*, not tags or registry manifest digests. */
export class TrustedRetainedImages {
  readonly #keeper: string;
  readonly #writer: string;
  readonly #collector: string;
  private constructor(keeper: string, writer: string, collector: string) {
    this.#keeper = keeper; this.#writer = writer; this.#collector = collector;
    Object.freeze(this);
  }
  static fromTrustedLocalIds(images: Readonly<{ keeper: string; writer: string; collector: string }>): TrustedRetainedImages {
    if (!images) throw new Error('Trusted immutable local image IDs required');
    const { keeper, writer, collector } = images;
    if (![keeper, writer, collector].every(id => typeof id === 'string' && /^sha256:[a-f0-9]{64}$/.test(id))) {
      throw new Error('Trusted immutable local image IDs required');
    }
    return new TrustedRetainedImages(keeper, writer, collector);
  }
  get keeper(): string { return this.#keeper; }
  get writer(): string { return this.#writer; }
  get collector(): string { return this.#collector; }
}

type Bounds = Readonly<{ timeoutMs: number; maxOutputBytes: number }>;
type DockerResult = Readonly<{ exitCode: number | null; stdout: Buffer; timedOut?: boolean; daemonGeneration: string }>;

/**
 * A TRUSTED injection, not a Docker client implementation. It must enforce every
 * requested time and byte bound, suppress stderr, and never perform an implicit
 * retry, pull, mount, exec, or other unrequested daemon effect. Every response
 * carries a non-reusable generation covering the SAME local daemon continuously
 * since the preceding response; a restart, replacement, lost monitoring, or
 * uncertain continuity MUST fail or change it. Ordinary Docker inspect/daemon ID
 * alone does not supply that guarantee.
 *
 * startWriter delivers the exact frame using a daemon-attached stdin, confirms
 * both start acceptance and full delivery, and does not use output/stream closure
 * as exit evidence. A failed/ambiguous start or delivery must throw. It must not
 * return container output. Its deadline and input size must be enforced.
 *
 * confirmStopped MUST independently establish that the specified container's
 * entire process population and all descendants are irreversibly gone and can
 * no longer hold or write the volume, including escaped sessions/fork races,
 * transferred descriptors, mappings, and pending asynchronous writes.
 * Merely observing Docker wait, inspect, PID 0, a closed stream, a signal, or a
 * successful removal is NOT such proof. The proof must remain valid and cover
 * daemon continuity until subsequent operations. This hook has NO implementation
 * here: a future real implementation needs a verified kernel/runtime barrier.
 */
export interface RetainedWorkspaceTransport {
  invoke(args: readonly string[], bounds: Bounds): Promise<DockerResult>;
  startWriter(id: string, frame: Buffer, bounds: Bounds): Promise<Readonly<{ accepted: true; daemonGeneration: string }>>;
  confirmStopped(id: string, role: 'writer' | 'collector' | 'keeper', bounds: Bounds): Promise<Readonly<{ confirmed: true; daemonGeneration: string }>>;
}

type ContainerState = {
  id: string; status: string; running: boolean; paused: boolean; restarting: boolean; dead: boolean;
  pid: number; exitCode: number; oom: boolean; error: string; startedAt: string; restartCount: number;
};

function privateDirectory(path: string): void {
  if (typeof process.getuid !== 'function' || !isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) {
    throw new Error('Private durable fence directory required');
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) throw new Error('Private durable fence directory required');
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('Private fence directory changed');
  } finally { closeSync(fd); }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function copiedFrame(input: Uint8Array): Buffer {
  if (!(input instanceof Uint8Array)) throw new Error('Invalid retained workspace input');
  const length: number = typedArrayByteLength.call(input);
  if (length < 1 || length > MAX_INPUT) throw new Error('Invalid retained workspace input size');
  const frame = Buffer.allocUnsafe(12 + length);
  frame.write('NSRWIN01', 0, 8, 'ascii'); frame.writeUInt32BE(length, 8);
  Uint8Array.prototype.set.call(frame.subarray(12), input);
  return frame;
}

function outputBytes(frame: Buffer): Buffer {
  if (frame.length < 12 || frame.length > MAX_OUTPUT + 12 || !frame.subarray(0, 8).equals(Buffer.from('NSRWOUT1'))) throw new Error('Invalid collector output');
  const length = frame.readUInt32BE(8);
  if (length > MAX_OUTPUT || frame.length !== 12 + length) throw new Error('Invalid collector output');
  return Buffer.from(frame.subarray(12));
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid daemon inspection');
  return value as Record<string, unknown>;
}

function json(bytes: Buffer): Record<string, unknown> {
  return object(JSON.parse(bytes.toString('utf8')) as unknown);
}

function state(bytes: Buffer, id: string): ContainerState {
  const s = json(bytes);
  if (s.id !== id || typeof s.status !== 'string' || typeof s.running !== 'boolean' || s.paused !== false ||
      s.restarting !== false || s.dead !== false || !Number.isSafeInteger(s.pid) || !Number.isSafeInteger(s.exitCode) ||
      (s.exitCode as number) < 0 || (s.exitCode as number) > 255 || typeof s.oom !== 'boolean' || s.error !== '' ||
      typeof s.startedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(s.startedAt) ||
      s.startedAt.startsWith('0001-') || s.restartCount !== 0) throw new Error('Invalid container state');
  return s as ContainerState;
}

/**
 * Experimental retained-volume lifecycle only, with NO default transport and no
 * production launcher integration. Trust is delegated explicitly, not inferred
 * from digest syntax or mocked tests. The caller must independently authorize
 * secret-free input and the three exact images. The images must contain /usr/bin/env
 * and the following fixed executables, with no environment or declared volumes:
 *
 * - retained-keeper-v1 never writes and remains running until stopped;
 * - retained-writer-v1 consumes exactly NSRWIN01 + uint32be length + input bytes
 *   from stdin and writes its result in /work/result. It receives no socket,
 *   credentials, host bind mounts, or external network access;
 * - retained-collector-v1 opens only /work/result without following symlinks or
 *   hardlinks, requires an ordinary file on that volume, reads at most 1 MiB,
 *   writes exactly NSRWOUT1 + uint32be length + bytes, and exits. All collected
 *   bytes remain untrusted and require separate validation and authorization.
 *
 * The trusted caller must use a private owner-only DURABLE LOCAL fence root and
 * exclusively control its ancestors; all NightShield Docker users of this daemon
 * must use the same root. An existing fence is NEVER resumed or replayed.
 * An independently assigned, stable operation ID must identify the same logical
 * handoff on every retry; its permanent claim must not be removed or rolled back.
 * A claim is retained even after successful cleanup, so a crash before the caller
 * records the outcome cannot replay that operation. A different ID bypasses this
 * protection; mapping IDs to handoffs and garbage collection are caller duties.
 * The caller must also trust the daemon, runtime, kernel, UID mapping, default seccomp
 * and LSM policy; quota enforcement; and a transport providing the strong
 * continuity and descendant-quiescence guarantees above. It must prohibit all
 * outside Docker/host actors from accessing the volume or containers, attaching
 * mounts, restarting/stopping them, or otherwise changing their state. A keeper
 * state check, Docker wait/inspect, or the local tmpfs probe alone establishes
 * none of these assumptions. A real transport and trusted images are absent.
 */
export class RetainedWorkspace {
  readonly #root: string;
  readonly #operationId: string;
  readonly #images: TrustedRetainedImages;
  readonly #transport: RetainedWorkspaceTransport;

  constructor(options: Readonly<{ fenceDirectory: string; operationId: string; images: TrustedRetainedImages; transport: RetainedWorkspaceTransport }>) {
    if (!options || typeof options.fenceDirectory !== 'string' || !isAbsolute(options.fenceDirectory) ||
        resolve(options.fenceDirectory) !== options.fenceDirectory || typeof options.operationId !== 'string' ||
        !/^[a-f0-9]{64}$/.test(options.operationId) || !(options.images instanceof TrustedRetainedImages) ||
        !options.transport || typeof options.transport.invoke !== 'function' ||
        typeof options.transport.startWriter !== 'function' || typeof options.transport.confirmStopped !== 'function') {
      throw new Error('Trusted retained workspace authorization and transport required');
    }
    this.#root = options.fenceDirectory; this.#operationId = options.operationId;
    this.#images = options.images; this.#transport = options.transport;
  }

  /** The deadline covers daemon calls and cleanup checks, not blocking local fsync. Errors after fencing require reconciliation. */
  async run(input: Uint8Array, timeoutMs: number): Promise<Readonly<
    { status: 'completed'; untrustedOutput: Buffer } | { status: 'writer-failed'; exitCode: number; oom: boolean }
  >> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIME) throw new Error('Invalid retained workspace timeout');
    const deadline = performance.now() + timeoutMs;
    const frame = copiedFrame(input); // Freeze before the first asynchronous operation.
    privateDirectory(this.#root);
    if (performance.now() >= deadline) throw new Error('Retained workspace timed out');

    const token = randomBytes(16).toString('hex');
    const names = { volume: `nsrw-${token}-volume`, keeper: `nsrw-${token}-keeper`,
      writer: `nsrw-${token}-writer`, collector: `nsrw-${token}-collector` };
    const fence = join(this.#root, FENCE);
    try { mkdirSync(fence, { mode: 0o700 }); }
    catch { throw new Error('Docker fence exists or cannot be acquired; reconciliation required'); }

    // Every possible resource is recorded and synced before even image inspect.
    // A crash at any point, including before this write completes, leaves a fence.
    const journal = join(fence, JOURNAL);
    let generation: string | undefined;
    const remaining = (cap = COMMAND_TIME): number => {
      const left = Math.floor(deadline - performance.now());
      if (left < 1) throw new Error('Deadline');
      return Math.min(left, cap);
    };
    const checkGeneration = (value: unknown): void => {
      if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid daemon generation');
      if (generation === undefined) generation = value;
      else if (generation !== value) throw new Error('Daemon continuity lost');
      remaining();
    };
    const invoke = async (args: readonly string[], maxOutputBytes: number, cap = COMMAND_TIME): Promise<Buffer> => {
      const result = await this.#transport.invoke(args, { timeoutMs: remaining(cap), maxOutputBytes });
      if (!result || result.exitCode !== 0 || (result.timedOut !== undefined && result.timedOut !== false) ||
          !Buffer.isBuffer(result.stdout) || result.stdout.length > maxOutputBytes) throw new Error('Daemon command failed');
      checkGeneration(result.daemonGeneration);
      return Buffer.from(result.stdout);
    };
    const exact = async (args: readonly string[], expected: string): Promise<void> => {
      const text = (await invoke(args, 256)).toString('utf8');
      if (text !== expected && text !== `${expected}\n`) throw new Error('Unexpected daemon response');
    };
    const inspect = async (id: string): Promise<ContainerState> => state(await invoke(['inspect', '--format', INSPECT_CONTAINER, id], 8192), id);
    const running = async (id: string): Promise<ContainerState> => {
      const s = await inspect(id);
      if (s.status !== 'running' || !s.running || s.pid <= 0 || s.oom) throw new Error('Keeper not running');
      return s;
    };
    const ended = async (id: string, exitCode: number): Promise<ContainerState> => {
      const s = await inspect(id);
      if (s.status !== 'exited' || s.running || s.pid !== 0 || s.exitCode !== exitCode) throw new Error('Container not terminated');
      return s;
    };
    const wait = async (id: string): Promise<number> => {
      const text = (await invoke(['wait', id], 32, MAX_TIME)).toString('utf8');
      if (!/^(?:0|[1-9][0-9]{0,2})\n?$/.test(text)) throw new Error('Invalid wait result');
      const code = Number(text);
      if (code > 255) throw new Error('Invalid wait result');
      return code;
    };
    const confirmStopped = async (id: string, role: 'writer' | 'collector' | 'keeper'): Promise<void> => {
      const result = await this.#transport.confirmStopped(id, role, { timeoutMs: remaining(), maxOutputBytes: 0 });
      if (!result || result.confirmed !== true) throw new Error('Container quiescence not confirmed');
      checkGeneration(result.daemonGeneration);
    };
    const create = async (role: 'keeper' | 'writer' | 'collector', image: string): Promise<string> => {
      const isWriter = role === 'writer';
      const args = ['create', '--pull=never', '--name', names[role], ...(isWriter ? ['--interactive'] : []),
        // Docker's empty PID/UTS modes select new private namespaces; "private"
        // is not a portable spelling for these two Docker CLI options.
        '--network=none', '--ipc=private', '--pid=', '--uts=', '--cgroupns=private',
        `--user=${WORKER_ID}`, '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
        '--pids-limit=64', '--memory=512m', '--memory-swap=512m', '--cpus=1', '--shm-size=4m',
        '--log-driver=none', '--ulimit', 'nofile=256:256', '--ulimit', 'core=0:0',
        '--no-healthcheck', '--restart=no', '--workdir=/', '--runtime=runc',
        '--mount', `type=volume,src=${names.volume},dst=/work,volume-nocopy${isWriter ? '' : ',readonly'}`,
        '--entrypoint', '/usr/bin/env', image, '-i', `/opt/nightshield/retained-${role}-v1`];
      const text = (await invoke(args, 256)).toString('utf8');
      if (!/^[a-f0-9]{64}\n?$/.test(text)) throw new Error('Invalid container ID');
      return text.endsWith('\n') ? text.slice(0, -1) : text;
    };

    try {
      const fd = openSync(journal, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ version: 1, operationId: this.#operationId, names, images: {
          keeper: this.#images.keeper, writer: this.#images.writer, collector: this.#images.collector,
        } }) + '\n');
        fsyncSync(fd);
      } finally { closeSync(fd); }
      syncDirectory(fence);
      syncDirectory(this.#root);
      // A persistent, create-once claim prevents replay even if the process dies
      // after cleanup but before its caller can persist the result. Fence first,
      // so an interruption at any point leaves at least one durable stop.
      try { mkdirSync(join(this.#root, `nightshield-retained-${this.#operationId}.claimed`), { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          // This invocation has made no daemon calls. Release only its new fence;
          // the prior permanent claim remains the no-replay barrier.
          unlinkSync(journal); rmdirSync(fence); syncDirectory(this.#root);
        }
        throw new Error('Operation already claimed or claim unavailable');
      }
      syncDirectory(this.#root);

      for (const image of [this.#images.keeper, this.#images.writer, this.#images.collector]) {
        const config = json(await invoke(['image', 'inspect', '--format', INSPECT_IMAGE, image], 8192));
        const env = config.env, volumes = config.volumes;
        if (config.id !== image || !(env === null || (Array.isArray(env) && env.length === 0)) ||
            !(volumes === null || (typeof volumes === 'object' && !Array.isArray(volumes) && Object.keys(volumes as object).length === 0))) {
          throw new Error('Unsafe image configuration');
        }
      }
      const labelKey = 'nightshield.retained-run';
      await exact(['volume', 'create', '--driver', 'local', '--label', `${labelKey}=${token}`,
        '--opt', 'type=tmpfs', '--opt', 'device=tmpfs', '--opt', `o=${VOLUME_OPTIONS}`, names.volume], names.volume);
      const volume = json(await invoke(['volume', 'inspect', '--format', INSPECT_VOLUME, names.volume], 8192));
      const opts = object(volume.options), labels = object(volume.labels);
      if (volume.name !== names.volume || volume.driver !== 'local' ||
          Object.keys(opts).sort((a, b) => a.localeCompare(b)).join(',') !== 'device,o,type' || opts.device !== 'tmpfs' || opts.type !== 'tmpfs' || opts.o !== VOLUME_OPTIONS ||
          Object.keys(labels).join(',') !== labelKey || labels[labelKey] !== token) throw new Error('Invalid volume configuration');

      const keeperId = await create('keeper', this.#images.keeper);
      await exact(['start', keeperId], keeperId);
      const keeper = await running(keeperId);
      const checkKeeper = async (): Promise<void> => {
        const current = await running(keeperId);
        if (current.pid !== keeper.pid || current.startedAt !== keeper.startedAt) throw new Error('Keeper changed');
      };
      const writerId = await create('writer', this.#images.writer);
      const started = await this.#transport.startWriter(writerId, frame, { timeoutMs: remaining(MAX_TIME), maxOutputBytes: 0 });
      if (!started || started.accepted !== true) throw new Error('Writer start not confirmed');
      checkGeneration(started.daemonGeneration);
      const writerExit = await wait(writerId);
      const writerState = await ended(writerId, writerExit);
      await confirmStopped(writerId, 'writer');
      await checkKeeper();

      let collectorId: string | undefined;
      let candidate: Buffer | undefined;
      if (writerExit === 0 && !writerState.oom) {
        collectorId = await create('collector', this.#images.collector);
        // Attached stdout is data only, never proof that a container has stopped.
        const collected = await invoke(['start', '--attach', collectorId], MAX_OUTPUT + 12, MAX_TIME);
        const collectorExit = await wait(collectorId);
        const collectorState = await ended(collectorId, collectorExit);
        await confirmStopped(collectorId, 'collector');
        await checkKeeper();
        if (collectorExit !== 0 || collectorState.oom) throw new Error('Collector failed');
        candidate = outputBytes(collected);
      }

      // Never force or retry removal. A lost response, timeout or failed stop
      // retains the journal and prevents a new run, even if an effect completed.
      if (collectorId) await exact(['rm', collectorId], collectorId);
      await exact(['rm', writerId], writerId);
      await checkKeeper();
      await exact(['stop', '--time=2', keeperId], keeperId);
      const keeperExit = await wait(keeperId);
      await ended(keeperId, keeperExit);
      await confirmStopped(keeperId, 'keeper');
      await exact(['rm', keeperId], keeperId);
      await exact(['volume', 'rm', names.volume], names.volume);

      // All resources and process populations are confirmed gone before release.
      unlinkSync(journal);
      rmdirSync(fence);
      syncDirectory(this.#root);
      return candidate !== undefined ? { status: 'completed', untrustedOutput: candidate } :
        { status: 'writer-failed', exitCode: writerExit, oom: writerState.oom };
    } catch {
      // No automatic resume, cleanup, repeated effects, diagnostics or untrusted
      // container bytes on an ambiguous path. The persistent fence is the stop.
      throw new Error('Retained workspace stopped; reconciliation required');
    }
  }
}
