import { constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { validateTirionResult } from './engineer.js';
import { PROVIDER_BRIDGE_PLACEHOLDER } from './provider-bridge.js';

const INPUT_MAGIC = Buffer.from('NSEIN001');
const OUTPUT_MAGIC = Buffer.from('NSEOUT01');
const MAX_ARCHIVE = 80 * 1024 * 1024;
const MAX_PROMPT = 64 * 1024;
const MAX_OUTPUT = 1024 * 1024;
const MAX_RESULT = 1_000_000;
const MAX_FILES = 10_000;
const MAX_CONTENT = 64 * 1024 * 1024;
const SOCKET = '/run/nightshield-provider.sock';
const PORT = 43921;
const DEADLINE = 105_000;

/**
 * Trusted integration boundary, NOT an isolation implementation. No implementation
 * or executable entry point is provided here. A future image must independently
 * ensure the Docker worker's private /work tmpfs, non-root identity, network=none,
 * empty environment, no host credentials/mounts, and trusted stdin. Its image,
 * CLI, runtime, IPC server and provider billing controls require separate approval.
 *
 * startBridge must use ONLY the supplied fixed socket and loopback port, and must
 * stop creating resources on abort. execute must run the image's trusted native
 * Tirion, never a shell; use exactly the supplied cwd, args and replacement env;
 * discard stderr; bound stdout; enforce timeout/abort; and resolve only after all
 * child processes have stopped. Rejection is ambiguous and retains the work tree,
 * even if no process was started. close must stop the bridge and its connections.
 * Callbacks and their implementations are trusted, not supplied by the model.
 */
export interface EngineerWorkerRuntime {
  readonly workDirectory: string;
  startBridge(socket: string, port: number, signal: AbortSignal): Promise<{ close(): Promise<void> }>;
  execute(options: Readonly<{
    args: readonly string[]; cwd: string; env: Readonly<Record<string, string>>;
    timeoutMs: number; maxOutputBytes: number; signal: AbortSignal;
  }>): Promise<{ exitCode: number | null; stdout: Buffer; timedOut?: boolean }>;
}

type Frame = { archive: Buffer; prompt: Buffer; path: string };
type Entry = { path: string; executable: boolean; content: Buffer };

function safeTarget(path: string): boolean {
  return /^src\/[A-Za-z0-9_./-]+\.ts$/.test(path) && !/[^A-Za-z0-9_./-]/.test(path) &&
    Buffer.byteLength(path) <= 100 && !path.split('/').some(part => !part || part === '.' || part === '..');
}

/** Read exactly one frame, without waiting for EOF; detect extra bytes while active. */
function observeFrame(input: Readable, controller: AbortController): { frame: Promise<Frame>; detach(): void } {
  let done = false;
  let used = 0;
  let size = 20;
  let bytes = Buffer.alloc(20);
  let accept!: (frame: Frame) => void;
  let reject!: (reason: Error) => void;
  const frame = new Promise<Frame>((ok, fail) => { accept = ok; reject = fail; });
  const fail = () => { controller.abort(); if (!done) reject(new Error('Invalid input')); };
  const onData = (value: unknown) => {
    if (!Buffer.isBuffer(value) || done) { fail(); return; }
    let offset = 0;
    while (offset < value.length) {
      const count = Math.min(size - used, value.length - offset);
      value.copy(bytes, used, offset, offset + count);
      used += count; offset += count;
      if (used !== size) continue;
      if (size === 20) {
        if (!bytes.subarray(0, 8).equals(INPUT_MAGIC)) { fail(); return; }
        const archive = bytes.readUInt32BE(8), prompt = bytes.readUInt32BE(12), path = bytes.readUInt32BE(16);
        if (archive < 1024 || archive > MAX_ARCHIVE || prompt < 1 || prompt > MAX_PROMPT || path < 1 || path > 100) { fail(); return; }
        size = 20 + archive + prompt + path;
        const expanded = Buffer.allocUnsafe(size); bytes.copy(expanded); bytes = expanded;
      } else {
        if (offset !== value.length) { fail(); return; }
        const archiveLength = bytes.readUInt32BE(8), promptLength = bytes.readUInt32BE(12);
        const pathBytes = bytes.subarray(20 + archiveLength + promptLength);
        const path = pathBytes.toString('utf8');
        const prompt = bytes.subarray(20 + archiveLength, 20 + archiveLength + promptLength);
        let promptText: string;
        try { promptText = new TextDecoder('utf-8', { fatal: true }).decode(prompt); } catch { fail(); return; }
        // Tirion can interpret a recognized slash command from an @file before
        // sending it to the model. A trusted prompt must be plain task text.
        if (!Buffer.from(path, 'utf8').equals(pathBytes) || !safeTarget(path) || prompt.includes(0) ||
            promptText.split(/\r?\n/).some(line => line.trimStart().startsWith('/'))) { fail(); return; }
        done = true;
        accept({ archive: bytes.subarray(20, 20 + archiveLength), prompt, path });
      }
    }
  };
  const onEnd = () => { if (!done) fail(); };
  const onError = () => fail();
  const onAbort = () => { if (!done) reject(new Error('Input aborted')); };
  input.on('data', onData); input.on('end', onEnd); input.on('error', onError); input.on('close', onEnd);
  controller.signal.addEventListener('abort', onAbort);
  return { frame, detach() {
    input.removeListener('data', onData); input.removeListener('end', onEnd);
    input.removeListener('error', onError); input.removeListener('close', onEnd);
    controller.signal.removeEventListener('abort', onAbort); input.pause();
  } };
}

function octal(header: Buffer, offset: number, width: number, value: number): void {
  header.write(value.toString(8).padStart(width - 1, '0') + '\0', offset, width, 'ascii');
}
function canonicalHeader(name: Buffer, size: number, executable: boolean): Buffer {
  const h = Buffer.alloc(512); name.copy(h);
  octal(h, 100, 8, executable ? 0o755 : 0o644);
  octal(h, 108, 8, 65534); octal(h, 116, 8, 65534); octal(h, 124, 12, size); octal(h, 136, 12, 0);
  h.fill(0x20, 148, 156); h[156] = 0x30; h.write('ustar\0', 257, 6, 'ascii'); h.write('00', 263, 2, 'ascii');
  let sum = 0; for (const byte of h) sum += byte;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return h;
}

/** Accept only the exact canonical regular-file USTAR form produced by snapshotArchive. */
function decodeArchive(archive: Buffer, target: string): Entry[] {
  if (archive.length % 512 !== 0) throw new Error('Invalid archive');
  const entries: Entry[] = [], names = new Set<string>();
  let offset = 0, total = 0, previous: Buffer | undefined, found = false;
  while (offset + 512 <= archive.length) {
    const h = archive.subarray(offset, offset + 512);
    if (h.every(byte => byte === 0)) {
      if (archive.length !== offset + 1024 || !archive.subarray(offset).every(byte => byte === 0) || !found) throw new Error('Invalid archive');
      return entries;
    }
    const nameField = h.subarray(0, 100);
    const nul = nameField.indexOf(0);
    const name = nameField.subarray(0, nul === -1 ? 100 : nul);
    let path: string;
    try { path = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(name); } catch { throw new Error('Invalid archive'); }
    const parts = path.split('/');
    if (!name.length || !Buffer.from(path).equals(name) || path.includes('\\') ||
        parts.some(part => !part || part === '.' || part === '..' || part === 'tirion-settings.toml') ||
        (previous && Buffer.compare(previous, name) >= 0) || entries.length >= MAX_FILES) throw new Error('Invalid archive');
    for (let i = 1; i < parts.length; i++) if (names.has(parts.slice(0, i).join('/'))) throw new Error('Invalid archive');
    const sizeField = h.subarray(124, 136).toString('ascii');
    if (!/^[0-7]{11}\0$/.test(sizeField)) throw new Error('Invalid archive');
    const length = Number.parseInt(sizeField.slice(0, 11), 8);
    const executable = h.subarray(100, 108).equals(Buffer.from('0000755\0'));
    if (!Number.isSafeInteger(length) || length > MAX_CONTENT || !h.equals(canonicalHeader(name, length, executable))) throw new Error('Invalid archive');
    total += length;
    const start = offset + 512, end = start + length, next = start + Math.ceil(length / 512) * 512;
    if (total > MAX_CONTENT || next > archive.length || !archive.subarray(end, next).every(byte => byte === 0)) throw new Error('Invalid archive');
    if (path === target) { if (executable) throw new Error('Invalid archive'); found = true; }
    entries.push({ path, executable, content: archive.subarray(start, end) }); names.add(path); previous = Buffer.from(name); offset = next;
  }
  throw new Error('Invalid archive');
}

function privateWorkDirectory(path: string): void {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path || typeof process.getuid !== 'function') throw new Error('Invalid work directory');
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) throw new Error('Invalid work directory');
}

function extract(entries: readonly Entry[], repo: string): void {
  mkdirSync(repo, { mode: 0o700 });
  const directories = new Set<string>([repo]);
  for (const entry of entries) {
    const parts = entry.path.split('/');
    let parent = repo;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      if (!directories.has(parent)) { mkdirSync(parent, { mode: 0o700 }); directories.add(parent); }
    }
    const fd = openSync(join(parent, parts[parts.length - 1]), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, entry.executable ? 0o700 : 0o600);
    try { writeFileSync(fd, entry.content); } finally { closeSync(fd); }
  }
}

/** Linux /proc/self/fd anchors every parent directory; the leaf is opened NOFOLLOW. */
function readCandidate(repoFd: number, path: string): Buffer {
  const parts = path.split('/');
  const fds: number[] = [];
  let dir = repoFd;
  const device = fstatSync(repoFd).dev;
  try {
    for (const part of parts.slice(0, -1)) {
      dir = openSync(`/proc/self/fd/${dir}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      fds.push(dir);
      if (fstatSync(dir).dev !== device) throw new Error('Invalid candidate');
    }
    const leaf = `/proc/self/fd/${dir}/${parts[parts.length - 1]}`;
    const before = lstatSync(leaf);
    if (!before.isFile() || before.dev !== device || before.nlink !== 1) throw new Error('Invalid candidate');
    const file = openSync(leaf, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    fds.push(file);
    const opened = fstatSync(file);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1 || opened.size > MAX_OUTPUT) throw new Error('Invalid candidate');
    const output = Buffer.allocUnsafe(MAX_OUTPUT + 1);
    let used = 0;
    while (used < output.length) {
      const count = readSync(file, output, used, output.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used > MAX_OUTPUT) throw new Error('Invalid candidate');
    return Buffer.from(output.subarray(0, used));
  } finally { for (const fd of fds.reverse()) closeSync(fd); }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolveResult, reject) => {
    const onAbort = () => { cleanup(); reject(new Error('Worker aborted')); };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    promise.then(value => { cleanup(); resolveResult(value); }, () => { cleanup(); reject(new Error('Worker failed')); });
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function settings(port: number): string {
  // These settings mirror the repository's isolated, dummy-provider wire fixture.
  return `[provider_profiles.google]\nbase_url = "http://127.0.0.1:${port}/v1beta"\n[provider_profiles.google.authentication.primary]\nsource = "environment"\nname = "MOCK_GEMINI_KEY"\n[model_profiles.mock]\nprovider_profile = "google"\nbase_model = "gemini-3.8-flash"\n[roles]\nbuild = "mock"\nask = "mock"\nutility = "mock"\n[subagents]\nenabled = false\n[routing]\nenabled = false\n[permissions]\ndeny = ["WebFetch(*)", "WebSearch(*)", "Net(*)", "Bash(*)", "MCP(*)", "Browser(*)"]\n`;
}

function cliOptions(repo: string, home: string, prompt: string, timeoutMs: number, signal: AbortSignal) {
  const args = ['--cd', repo, '--mode', 'build', '--build-provider-profile', 'google', '--build-base-model', 'gemini-3.8-flash',
    '--access', 'workspace', '--prompt-permission-mode', 'fail-on-ask', '--format', 'result-json', '--timeout', '90',
    '--max-model-requests', '4', '--ephemeral', '--no-subagents', '--no-memory-auto-save',
    ...['read_slice', 'grep', 'glob', 'apply_patch', 'write_file'].flatMap(name => ['--allow-tool', name]), '--prompt', `@${prompt}`];
  return { args, cwd: repo, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: home, TIRION_HOME: home,
    TIRION_SUBAGENTS_ENABLED: 'false', TIRION_ROUTING_ENABLED: 'false', MOCK_GEMINI_KEY: PROVIDER_BRIDGE_PLACEHOLDER },
    timeoutMs, maxOutputBytes: MAX_RESULT, signal };
}

/**
 * Handle one supervisor frame using a trusted injected runtime. The return value is
 * an UNTRUSTED candidate frame, not authorization, verification, or readiness.
 * Input authenticity is supplied by the supervisor's private stdin; v1 has no MAC.
 * Because stdin may remain open, bytes sent after completion cannot be ruled out;
 * extra bytes received while this operation is active abort it.
 */
export async function engineerWorkerFrame(input: Readable, runtime: EngineerWorkerRuntime, timeoutMs = DEADLINE): Promise<Buffer> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > DEADLINE || !runtime ||
      typeof runtime.startBridge !== 'function' || typeof runtime.execute !== 'function') throw new Error('Worker failed');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const deadline = performance.now() + timeoutMs;
  const check = () => { if (controller.signal.aborted || performance.now() >= deadline) { controller.abort(); throw new Error('Worker failed'); } };
  const observed = observeFrame(input, controller);
  let root: string | undefined;
  let rootIdentity: { dev: number; ino: number } | undefined;
  let repoFd: number | undefined;
  let bridgePromise: Promise<{ close(): Promise<void> }> | undefined;
  let bridgeClose: Promise<void> | undefined;
  let executionSettled: Promise<void> | undefined;
  let executionStopped = true;
  const closeBridge = (bridge: { close(): Promise<void> }) => bridgeClose ??= Promise.resolve().then(() => bridge.close());
  let candidate: Buffer | undefined;
  let failed = false;
  try {
    const frame = await abortable(observed.frame, controller.signal); check();
    const entries = decodeArchive(frame.archive, frame.path); check();
    privateWorkDirectory(runtime.workDirectory); check();
    root = mkdtempSync(join(runtime.workDirectory, 'nightshield-engineer-'));
    const stat = lstatSync(root); rootIdentity = { dev: stat.dev, ino: stat.ino };
    const repo = join(root, 'repo'), home = join(root, 'home'), prompt = join(root, 'prompt.txt');
    mkdirSync(home, { mode: 0o700 }); mkdirSync(join(home, 'config'), { mode: 0o700 });
    writeFileSync(join(home, 'config', 'user-settings.toml'), settings(PORT), { mode: 0o600, flag: 'wx' });
    writeFileSync(prompt, frame.prompt, { mode: 0o600, flag: 'wx' });
    extract(entries, repo); check();
    repoFd = openSync(repo, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    bridgePromise = Promise.resolve().then(() => runtime.startBridge(SOCKET, PORT, controller.signal));
    const bridge = await abortable(bridgePromise, controller.signal); check();
    const remaining = Math.max(1, Math.min(95_000, Math.floor(deadline - performance.now())));
    executionStopped = false;
    const execution = Promise.resolve().then(() => runtime.execute(cliOptions(repo, home, prompt, remaining, controller.signal)));
    // A rejection may leave live descendants; settlement alone is not quiescence.
    executionSettled = execution.then(() => { executionStopped = true; }, () => {});
    const result = await abortable(execution, controller.signal);
    check();
    if (!result || result.timedOut || !Buffer.isBuffer(result.stdout) || result.stdout.length > MAX_RESULT) throw new Error('Worker failed');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(result.stdout);
    validateTirionResult(text, result.exitCode);
    await abortable(closeBridge(bridge), controller.signal); check();
    candidate = readCandidate(repoFd, frame.path); check();
  } catch { failed = true; }
  finally {
    if (repoFd !== undefined) { try { closeSync(repoFd); } catch { failed = true; } }
    // Even on timeout, arrange to close a bridge whose startup resolves late.
    if (bridgePromise) {
      const closing = bridgePromise.then(closeBridge);
      const cleanupController = new AbortController();
      const cleanupTimer = setTimeout(() => cleanupController.abort(), 2_000);
      try { await abortable(closing, cleanupController.signal); } catch { failed = true; }
      finally { clearTimeout(cleanupTimer); }
    }
    // Abort is only a request to stop. Never remove files while an injected
    // runtime might still have live descendants in the work tree.
    if (executionSettled && !executionStopped) {
      const cleanupController = new AbortController();
      const cleanupTimer = setTimeout(() => cleanupController.abort(), 2_000);
      try { await abortable(executionSettled, cleanupController.signal); } catch { failed = true; }
      finally { clearTimeout(cleanupTimer); }
    }
    if (!executionStopped) failed = true;
    if (root && rootIdentity && executionStopped) {
      try {
        const stat = lstatSync(root);
        if (!stat.isDirectory() || stat.dev !== rootIdentity.dev || stat.ino !== rootIdentity.ino) {
          failed = true;
        } else {
          rmSync(root, { recursive: true });
        }
      } catch { failed = true; }
    }
    observed.detach(); clearTimeout(timer);
  }
  if (failed || !candidate || controller.signal.aborted || performance.now() >= deadline) throw new Error('Worker failed');
  const header = Buffer.alloc(12); OUTPUT_MAGIC.copy(header); header.writeUInt32BE(candidate.length, 8);
  return Buffer.concat([header, candidate]);
}

/** Framed stdout only; all error details and environment are suppressed. */
export async function serveEngineerWorker(input: Readable, output: Writable, stderr: Writable, runtime: EngineerWorkerRuntime, timeoutMs = DEADLINE): Promise<number> {
  const deadline = performance.now() + timeoutMs;
  try {
    const frame = await engineerWorkerFrame(input, runtime, timeoutMs);
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error('Worker failed');
    await new Promise<void>((resolveResult, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true; clearTimeout(timer); output.removeListener('error', onError);
        if (error) reject(error); else resolveResult();
      };
      const onError = () => finish(new Error('Output failed'));
      const timer = setTimeout(() => { output.destroy(); finish(new Error('Output failed')); }, remaining);
      output.once('error', onError);
      try { output.end(frame, () => finish()); } catch { finish(new Error('Output failed')); }
    });
    return 0;
  } catch {
    try { output.end(); } catch { /* transport failure */ }
    // Do not forward exception messages, child output, paths, or environment.
    stderr.once('error', () => {});
    try { stderr.write('Engineer worker failed\n'); } catch { /* transport failure */ }
    return 1;
  }
}
