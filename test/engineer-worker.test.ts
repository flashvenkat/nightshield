import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareEngineerInput } from '../src/engineer-container.js';
import { engineerWorkerFrame, serveEngineerWorker, type EngineerWorkerRuntime } from '../src/engineer-worker.js';
import { PROVIDER_BRIDGE_PLACEHOLDER } from '../src/provider-bridge.js';
import { snapshotArchive } from '../src/snapshot-archive.js';
import { Snapshot, type SnapshotFile } from '../src/snapshot.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs(); vi.useRealTimers();
});
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const file = (path: string, content: string, executable = false): SnapshotFile => ({ path, content: Buffer.from(content), executable });
const baseline = () => Snapshot.fromUntrustedFiles([file('README.md', 'documentation'), file('src/main.ts', 'original'), file('src/sub/other.ts', 'other')]);
const promptText = 'Repair only the authorized source file.';
function prepared() {
  const snapshot = baseline(), prompt = Buffer.from(promptText);
  return prepareEngineerInput({ snapshot, expectedSnapshotDigest: snapshot.digest, prompt, expectedPromptSha256: digest(prompt), authorizedPath: 'src/main.ts' });
}
function frame(options: { archive?: Buffer; prompt?: Buffer; path?: string } = {}): Buffer {
  const p = prepared(), archive = options.archive ?? p.snapshotArchive(), prompt = options.prompt ?? p.prompt();
  const path = Buffer.from(options.path ?? p.authorizedPath);
  const header = Buffer.alloc(20); header.write('NSEIN001'); header.writeUInt32BE(archive.length, 8); header.writeUInt32BE(prompt.length, 12); header.writeUInt32BE(path.length, 16);
  return Buffer.concat([header, archive, prompt, path]);
}
const okResult = () => ({ exitCode: 0, stdout: Buffer.from('{"exit_code":0,"exit_classification":"success","final_text":"ignored"}') });
function sink() {
  const chunks: Buffer[] = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
  return { stream, bytes: () => Buffer.concat(chunks) };
}
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'ns-worker-test-')); roots.push(root);
  const close = vi.fn(async () => {});
  const startBridge = vi.fn<EngineerWorkerRuntime['startBridge']>(async () => ({ close }));
  const execute = vi.fn<EngineerWorkerRuntime['execute']>(async options => {
    writeFileSync(join(options.cwd, 'src/main.ts'), 'candidate');
    return okResult();
  });
  const runtime: EngineerWorkerRuntime = { workDirectory: root, startBridge, execute };
  const input = new PassThrough();
  const out = sink(), err = sink();
  const launch = (bytes = frame(), timeout = 5000, end = true) => {
    const result = serveEngineerWorker(input, out.stream, err.stream, runtime, timeout);
    if (end) input.end(bytes); else input.write(bytes);
    return result;
  };
  return { root, close, startBridge, execute, runtime, input, out, err, launch };
}
function resultBytes(candidate: Uint8Array): Buffer {
  const header = Buffer.alloc(12); header.write('NSEOUT01'); header.writeUInt32BE(candidate.byteLength, 8);
  return Buffer.concat([header, Buffer.from(candidate)]);
}
function recalculateChecksum(archive: Buffer, offset = 0): void {
  archive.fill(0x20, offset + 148, offset + 156);
  let sum = 0; for (const byte of archive.subarray(offset, offset + 512)) sum += byte;
  archive.write(sum.toString(8).padStart(6, '0') + '\0 ', offset + 148, 8, 'ascii');
}
function changedName(name: string): Buffer {
  const archive = prepared().snapshotArchive();
  archive.fill(0, 0, 100); archive.write(name, 0, 100, 'utf8'); recalculateChecksum(archive);
  return archive;
}

describe('worker protocol and authenticated supervisor input', () => {
  it('processes a fragmented real prepared archive without waiting for EOF; outputs only the candidate and cleans up', async () => {
    const f = fixture();
    vi.stubEnv('NIGHTSHIELD_HOST_SECRET', 'never-forward-this');
    f.execute.mockImplementation(async options => {
      expect(readFileSync(join(options.cwd, 'README.md'), 'utf8')).toBe('documentation');
      expect(readFileSync(join(options.cwd, 'src/main.ts'), 'utf8')).toBe('original');
      expect(readFileSync(join(dirname(options.cwd), 'prompt.txt'), 'utf8')).toBe(promptText);
      const config = readFileSync(join(options.env.HOME, 'config/user-settings.toml'), 'utf8');
      expect(config).toContain('base_url = "http://127.0.0.1:43921/v1beta"');
      expect(config).toContain('name = "MOCK_GEMINI_KEY"');
      expect(config).toContain('base_model = "gemini-3.8-flash"');
      expect(options.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: options.env.HOME, TIRION_HOME: options.env.HOME,
        TIRION_SUBAGENTS_ENABLED: 'false', TIRION_ROUTING_ENABLED: 'false', MOCK_GEMINI_KEY: PROVIDER_BRIDGE_PLACEHOLDER });
      expect(JSON.stringify(options.env)).not.toContain('never-forward-this');
      expect(options.args).toEqual(expect.arrayContaining(['--mode', 'build', '--build-provider-profile', 'google', '--build-base-model', 'gemini-3.8-flash',
        '--access', 'workspace', '--prompt-permission-mode', 'fail-on-ask', '--format', 'result-json', '--timeout', '90', '--ephemeral', '--no-subagents', '--max-model-requests', '4']));
      expect(options.args.slice(-2)).toEqual(['--prompt', `@${join(dirname(options.cwd), 'prompt.txt')}`]);
      expect(options.args.filter(arg => arg === '--allow-tool')).toHaveLength(5);
      expect(options.args).not.toContain('shell');
      expect(options.timeoutMs).toBeGreaterThan(0); expect(options.timeoutMs).toBeLessThanOrEqual(5000);
      expect(options.maxOutputBytes).toBe(1_000_000);
      writeFileSync(join(options.cwd, 'src/main.ts'), Buffer.from([0, 255, 65]));
      return okResult();
    });
    const request = frame();
    const pending = serveEngineerWorker(f.input, f.out.stream, f.err.stream, f.runtime, 5000);
    f.input.write(request.subarray(0, 7)); f.input.write(request.subarray(7, 20));
    f.input.write(request.subarray(20, 531)); f.input.write(request.subarray(531));
    expect(await pending).toBe(0); // The input stream remains open.
    expect(f.input.writableEnded).toBe(false);
    expect(f.out.bytes()).toEqual(resultBytes(Buffer.from([0, 255, 65])));
    expect(f.err.bytes()).toEqual(Buffer.alloc(0));
    expect(f.startBridge).toHaveBeenCalledOnce();
    expect(f.startBridge.mock.calls[0].slice(0, 2)).toEqual(['/run/nightshield-provider.sock', 43921]);
    expect(f.close).toHaveBeenCalledOnce(); expect(readdirSync(f.root)).toEqual([]);
    f.input.end();
  });

  it('accepts bounded empty and one-mebibyte binary candidates', async () => {
    for (const candidate of [Buffer.alloc(0), Buffer.alloc(1024 * 1024, 0xff)]) {
      const f = fixture();
      f.execute.mockImplementation(async options => { writeFileSync(join(options.cwd, 'src/main.ts'), candidate); return okResult(); });
      expect(await f.launch()).toBe(0); expect(f.out.bytes().equals(resultBytes(candidate))).toBe(true);
      expect(readdirSync(f.root)).toEqual([]);
    }
  });

  it.each(['short header', 'truncated body', 'bad magic', 'oversized archive', 'empty prompt', 'huge prompt', 'bad utf8', 'nul prompt', 'slash command', 'trailing', 'unsafe target', 'newline target', 'empty path'])('rejects invalid input: %s', async kind => {
    const f = fixture();
    let input = frame();
    if (kind === 'short header') input = input.subarray(0, 19);
    if (kind === 'truncated body') input = input.subarray(0, input.length - 1);
    if (kind === 'bad magic') input[0] = 0;
    if (kind === 'oversized archive') input.writeUInt32BE(80 * 1024 * 1024 + 1, 8);
    if (kind === 'empty prompt') input = frame({ prompt: Buffer.alloc(0) });
    if (kind === 'huge prompt') input = frame({ prompt: Buffer.alloc(65537, 97) });
    if (kind === 'bad utf8') input = frame({ prompt: Buffer.from([0xff]) });
    if (kind === 'nul prompt') input = frame({ prompt: Buffer.from([0x41, 0]) });
    if (kind === 'slash command') input = frame({ prompt: Buffer.from('hello\n/command') });
    if (kind === 'trailing') input = Buffer.concat([input, Buffer.from('extra')]);
    if (kind === 'unsafe target') input = frame({ path: 'src/../private.ts' });
    if (kind === 'newline target') input = frame({ path: 'src/main.ts\n' });
    if (kind === 'empty path') input = frame({ path: '' });
    expect(await f.launch(input)).toBe(1);
    expect(f.out.bytes()).toEqual(Buffer.alloc(0));
    expect(f.err.bytes().toString()).toBe('Engineer worker failed\n');
    expect(f.startBridge).not.toHaveBeenCalled(); expect(f.execute).not.toHaveBeenCalled();
    expect(readdirSync(f.root)).toEqual([]);
  });

  it('aborts if more input arrives during the CLI run', async () => {
    const f = fixture();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    f.execute.mockImplementation(async options => {
      entered();
      return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('private runtime detail')), { once: true }));
    });
    const pending = f.launch(frame(), 5000, false);
    await started; f.input.write(Buffer.from('trailing'));
    expect(await pending).toBe(1); expect(f.out.bytes()).toEqual(Buffer.alloc(0));
    expect(f.close).toHaveBeenCalledOnce(); expect(readdirSync(f.root)).toHaveLength(1);
    f.input.end();
  });
});

describe('canonical snapshot archive extraction', () => {
  it.each(['parent traversal', 'absolute path', 'backslash', 'dot segment', 'invalid utf8', 'symlink', 'hardlink', 'prefix', 'checksum', 'padding', 'missing terminator', 'extra terminator', 'duplicate', 'file parent', 'missing target', 'executable target', 'shared settings'])('rejects malicious or noncanonical archive: %s', async kind => {
    const f = fixture();
    let archive = prepared().snapshotArchive();
    if (kind === 'parent traversal') archive = changedName('src/../escape.ts');
    if (kind === 'absolute path') archive = changedName('/outside');
    if (kind === 'backslash') archive = changedName('bad\\escape');
    if (kind === 'dot segment') archive = changedName('src/./evil');
    if (kind === 'invalid utf8') { archive[0] = 0xff; recalculateChecksum(archive); }
    if (kind === 'symlink') { archive[156] = 0x32; recalculateChecksum(archive); }
    if (kind === 'hardlink') { archive[156] = 0x31; recalculateChecksum(archive); }
    if (kind === 'prefix') { archive[345] = 0x61; recalculateChecksum(archive); }
    if (kind === 'checksum') archive[148] ^= 1;
    if (kind === 'padding') archive[512 + Buffer.byteLength('documentation')] = 1;
    if (kind === 'missing terminator') archive = archive.subarray(0, archive.length - 512);
    if (kind === 'extra terminator') archive = Buffer.concat([archive, Buffer.alloc(512)]);
    if (kind === 'duplicate') archive = changedName('src/main.ts');
    if (kind === 'file parent') archive = changedName('src');
    if (kind === 'missing target') archive = snapshotArchive(Snapshot.fromUntrustedFiles([file('src/other.ts', 'not-target')]));
    if (kind === 'executable target') archive = snapshotArchive(Snapshot.fromUntrustedFiles([file('src/main.ts', 'executable', true)]));
    if (kind === 'shared settings') archive = snapshotArchive(Snapshot.fromUntrustedFiles([file('src/main.ts', 'safe'), file('tirion-settings.toml', '[provider_profiles.google]')]));
    expect(await f.launch(frame({ archive }))).toBe(1);
    expect(f.startBridge).not.toHaveBeenCalled(); expect(f.execute).not.toHaveBeenCalled();
    expect(f.out.bytes()).toEqual(Buffer.alloc(0)); expect(readdirSync(f.root)).toEqual([]);
  });

  it('extracts UTF-8 names and executable non-target files from an authentic archive', async () => {
    const f = fixture();
    const archive = snapshotArchive(Snapshot.fromUntrustedFiles([file('src/main.ts', 'old'), file('é.txt', 'unicode'), file('tools/helper', 'helper', true)]));
    f.execute.mockImplementation(async options => {
      expect(readFileSync(join(options.cwd, 'é.txt'), 'utf8')).toBe('unicode');
      expect(readFileSync(join(options.cwd, 'tools/helper'), 'utf8')).toBe('helper');
      writeFileSync(join(options.cwd, 'src/main.ts'), 'new'); return okResult();
    });
    expect(await f.launch(frame({ archive }))).toBe(0);
    expect(f.out.bytes()).toEqual(resultBytes(Buffer.from('new')));
  });
});

describe('bounded candidate file', () => {
  it.each(['leaf symlink', 'parent symlink', 'hardlink', 'missing', 'directory', 'oversized'])('refuses unsafe output: %s', async kind => {
    const f = fixture();
    const outside = mkdtempSync(join(realpathSync(tmpdir()), 'ns-worker-outside-')); roots.push(outside);
    const secret = join(outside, 'main.ts'); writeFileSync(secret, 'external private data');
    f.execute.mockImplementation(async options => {
      const src = join(options.cwd, 'src'), target = join(src, 'main.ts');
      if (kind === 'parent symlink') { rmSync(src, { recursive: true }); symlinkSync(outside, src); }
      else {
        unlinkSync(target);
        if (kind === 'leaf symlink') symlinkSync(secret, target);
        if (kind === 'hardlink') linkSync(secret, target);
        if (kind === 'directory') mkdirSync(target);
        if (kind === 'oversized') writeFileSync(target, Buffer.alloc(1024 * 1024 + 1));
      }
      return okResult();
    });
    expect(await f.launch()).toBe(1);
    expect(f.out.bytes()).toEqual(Buffer.alloc(0));
    expect(f.err.bytes().toString()).not.toContain('external private data');
    expect(readFileSync(secret, 'utf8')).toBe('external private data');
    expect(f.close).toHaveBeenCalledOnce(); expect(readdirSync(f.root)).toEqual([]);
  });

  it('does not recursively delete a replaced work root or follow a cleanup symlink', async () => {
    const f = fixture();
    const outside = mkdtempSync(join(realpathSync(tmpdir()), 'ns-worker-outside-')); roots.push(outside);
    const secret = join(outside, 'keep.txt'); writeFileSync(secret, 'do not delete');
    f.execute.mockImplementation(async options => {
      const root = dirname(options.cwd);
      renameSync(root, root + '-moved'); symlinkSync(outside, root);
      return okResult();
    });
    expect(await f.launch()).toBe(1); expect(f.out.bytes()).toEqual(Buffer.alloc(0));
    expect(readFileSync(secret, 'utf8')).toBe('do not delete');
    expect(readdirSync(f.root).length).toBeGreaterThan(0); // Reconciliation, not an unsafe cleanup.
  });
});

describe('mocked CLI lifecycle and confidential failures', () => {
  it.each(['throw', 'process exit', 'timeout', 'permission fail', 'incomplete', 'bad schema', 'bad json', 'too large', 'invalid utf8'])('fails closed for %s without leaking CLI output', async kind => {
    const f = fixture();
    f.execute.mockImplementation(async () => {
      if (kind === 'throw') throw new Error('sensitive CLI exception');
      if (kind === 'process exit') return { ...okResult(), exitCode: 1 };
      if (kind === 'timeout') return { ...okResult(), timedOut: true };
      if (kind === 'permission fail') return { exitCode: 1, stdout: Buffer.from('{"exit_code":1,"exit_classification":"permission_fail","error":"sensitive CLI result"}') };
      if (kind === 'incomplete') return { exitCode: 0, stdout: Buffer.from('{"exit_code":0,"exit_classification":"incomplete"}') };
      if (kind === 'bad schema') return { exitCode: 0, stdout: Buffer.from('{"exit_code":"sensitive CLI result"}') };
      if (kind === 'bad json') return { exitCode: 0, stdout: Buffer.from('sensitive CLI result') };
      if (kind === 'too large') return { exitCode: 0, stdout: Buffer.alloc(1_000_001, 0x41) };
      return { exitCode: 0, stdout: Buffer.from([0xff]) };
    });
    expect(await f.launch()).toBe(1); expect(f.out.bytes()).toEqual(Buffer.alloc(0));
    expect(f.err.bytes().toString()).toBe('Engineer worker failed\n');
    expect(f.close).toHaveBeenCalledOnce();
    expect(readdirSync(f.root)).toHaveLength(kind === 'throw' ? 1 : 0);
  });

  it('enforces the deadline and abort signal for a stalled CLI', async () => {
    const f = fixture();
    let sawAbort = false;
    f.execute.mockImplementation(async options => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => { sawAbort = true; reject(new Error('private timeout data')); }, { once: true });
    }));
    expect(await f.launch(frame(), 40)).toBe(1);
    expect(sawAbort).toBe(true); expect(f.close).toHaveBeenCalledOnce();
    expect(f.out.bytes()).toEqual(Buffer.alloc(0)); expect(readdirSync(f.root)).toHaveLength(1);
  });

  it('retains the work tree when the runtime ignores abort and may still have descendants', async () => {
    const f = fixture();
    f.execute.mockImplementation(async () => new Promise(() => {}));
    expect(await f.launch(frame(), 30)).toBe(1);
    expect(f.out.bytes()).toEqual(Buffer.alloc(0));
    expect(f.err.bytes().toString()).toBe('Engineer worker failed\n');
    expect(f.close).toHaveBeenCalledOnce();
    expect(readdirSync(f.root)).toHaveLength(1); // Manual reconciliation, not unsafe cleanup.
  }, 5000);

  it('bounds a stalled stdout transport and reports failure', async () => {
    const f = fixture();
    const output = new Writable({ write(_chunk, _encoding, _callback) { /* stalled reader */ } });
    const pending = serveEngineerWorker(f.input, output, f.err.stream, f.runtime, 150);
    f.input.end(frame());
    expect(await pending).toBe(1);
    expect(output.destroyed).toBe(true);
    expect(f.err.bytes().toString()).toBe('Engineer worker failed\n');
    expect(f.close).toHaveBeenCalledOnce(); expect(readdirSync(f.root)).toEqual([]);
  });

  it('bounds input that never completes, without opening a bridge', async () => {
    const f = fixture();
    const pending = f.launch(Buffer.from('NSEIN001'), 30, false);
    expect(await pending).toBe(1); expect(f.startBridge).not.toHaveBeenCalled();
    expect(f.out.bytes()).toEqual(Buffer.alloc(0)); expect(readdirSync(f.root)).toEqual([]);
    f.input.end();
  });

  it('cleans up and hides errors from bridge startup and closure', async () => {
    for (const phase of ['startup', 'close']) {
      const f = fixture();
      if (phase === 'startup') f.startBridge.mockRejectedValue(new Error('private bridge startup'));
      else f.close.mockRejectedValue(new Error('private bridge shutdown'));
      expect(await f.launch()).toBe(1);
      expect(f.out.bytes()).toEqual(Buffer.alloc(0)); expect(f.err.bytes().toString()).toBe('Engineer worker failed\n');
      expect(readdirSync(f.root)).toEqual([]);
    }
  });

  it('closes a bridge that finishes starting after abort', async () => {
    const f = fixture();
    f.startBridge.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 50)); return { close: f.close };
    });
    expect(await f.launch(frame(), 20)).toBe(1);
    expect(f.close).toHaveBeenCalledOnce(); expect(f.execute).not.toHaveBeenCalled();
    expect(f.out.bytes()).toEqual(Buffer.alloc(0)); expect(readdirSync(f.root)).toEqual([]);
  });

  it('requires an owner-only real work directory and never follows its symlink', async () => {
    const f = fixture();
    chmodSync(f.root, 0o755);
    expect(await f.launch()).toBe(1); expect(f.startBridge).not.toHaveBeenCalled();
    const f2 = fixture();
    const link = join(f2.root, 'link'); symlinkSync(f.root, link);
    const runtime = { ...f2.runtime, workDirectory: link };
    const input = new PassThrough(); const pending = engineerWorkerFrame(input, runtime, 1000); input.end(frame());
    await expect(pending).rejects.toThrow('Worker failed');
    expect(f2.startBridge).not.toHaveBeenCalled(); expect(existsSync(f.root)).toBe(true);
  });

  it.each([0, -1, 105001, 1.5, NaN, Infinity])('rejects invalid worker deadline %s', async timeout => {
    const f = fixture();
    await expect(engineerWorkerFrame(f.input, f.runtime, timeout)).rejects.toThrow('Worker failed');
    expect(f.startBridge).not.toHaveBeenCalled(); expect(f.execute).not.toHaveBeenCalled();
  });
});
