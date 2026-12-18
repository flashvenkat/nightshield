import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serveEngineerWorker } from '../src/engineer-worker.js';
import { snapshotArchive } from '../src/snapshot-archive.js';
import { Snapshot } from '../src/snapshot.js';

const forbidden = vi.hoisted(() => ({
  spawn: vi.fn(), spawnSync: vi.fn(), exec: vi.fn(), execSync: vi.fn(),
  execFile: vi.fn(), execFileSync: vi.fn(), fork: vi.fn(), bridge: vi.fn(),
}));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: forbidden.spawn, spawnSync: forbidden.spawnSync, exec: forbidden.exec, execSync: forbidden.execSync,
  execFile: forbidden.execFile, execFileSync: forbidden.execFileSync, fork: forbidden.fork,
}));
vi.mock('../src/provider-bridge.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/provider-bridge.js')>(),
  startProviderBridge: forbidden.bridge,
}));

const roots: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('Signaling is forbidden in this test'); });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sink() {
  const chunks: Buffer[] = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
  return { stream, bytes: () => Buffer.concat(chunks) };
}
function assertNoNativeActivity() {
  expect(forbidden.spawn).not.toHaveBeenCalled();
  expect(forbidden.spawnSync).not.toHaveBeenCalled();
  expect(forbidden.exec).not.toHaveBeenCalled();
  expect(forbidden.execSync).not.toHaveBeenCalled();
  expect(forbidden.execFile).not.toHaveBeenCalled();
  expect(forbidden.execFileSync).not.toHaveBeenCalled();
  expect(forbidden.fork).not.toHaveBeenCalled();
  expect(process.kill).not.toHaveBeenCalled();
  expect(forbidden.bridge).not.toHaveBeenCalled();
}
function frame(): Buffer {
  const archive = snapshotArchive(Snapshot.fromUntrustedFiles([
    { path: 'src/main.ts', content: Buffer.from('original'), executable: false },
  ]));
  const prompt = Buffer.from('Repair the authorized file.');
  const path = Buffer.from('src/main.ts');
  const header = Buffer.alloc(20);
  header.write('NSEIN001');
  header.writeUInt32BE(archive.length, 8);
  header.writeUInt32BE(prompt.length, 12);
  header.writeUInt32BE(path.length, 16);
  return Buffer.concat([header, archive, prompt, path]);
}

describe('fail-closed native worker boundary', () => {
  it('never starts on import, even when argv impersonates the module entrypoint', async () => {
    const originalArgv = process.argv;
    const originalExitCode = process.exitCode;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      process.argv = [process.execPath, resolve('src/engineer-worker-runtime.ts'), '--stdio', '--ipc-socket', '/run/nightshield-provider.sock'];
      vi.resetModules();
      await import('../src/engineer-worker-runtime.js');
      expect(stderr).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(originalExitCode);
      assertNoNativeActivity();
    } finally {
      process.argv = originalArgv;
      process.exitCode = originalExitCode;
    }
  });

  it('rejects both bridge startup and execution without examining untrusted options', async () => {
    const { createEngineerWorkerRuntime } = await import('../src/engineer-worker-runtime.js');
    const runtime = createEngineerWorkerRuntime();
    const signal = new AbortController().signal;
    expect(Object.isFrozen(runtime)).toBe(true);
    expect(runtime.workDirectory).toBe('/work');
    await expect(runtime.startBridge('/run/nightshield-provider.sock', 43921, signal))
      .rejects.toThrow('Engineer worker runtime unavailable');
    const options = new Proxy({} as Parameters<typeof runtime.execute>[0], {
      get() { throw new Error('sensitive option must not be read'); },
    });
    await expect(runtime.execute(options)).rejects.toThrow('Engineer worker runtime unavailable');
    assertNoNativeActivity();
  });

  it('refuses execution before and after abort without starting children or a bridge', async () => {
    const { createEngineerWorkerRuntime } = await import('../src/engineer-worker-runtime.js');
    const runtime = createEngineerWorkerRuntime();
    const controller = new AbortController();
    const options = { args: ['--prompt', '@private'], cwd: '/work/repo', env: { PRIVATE: 'sensitive' },
      timeoutMs: 1000, maxOutputBytes: 10, signal: controller.signal };
    await expect(runtime.execute(options)).rejects.toThrow('Engineer worker runtime unavailable');
    controller.abort();
    await expect(runtime.execute(options)).rejects.toThrow('Engineer worker runtime unavailable');
    await expect(runtime.startBridge('/run/nightshield-provider.sock', 43921, controller.signal))
      .rejects.toThrow('Engineer worker runtime unavailable');
    assertNoNativeActivity();
  });

  it('explicit stdio entrypoint fails immediately and emits only a fixed stderr diagnostic', async () => {
    const { runEngineerWorkerStdio } = await import('../src/engineer-worker-runtime.js');
    const err = sink();
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const resume = vi.spyOn(process.stdin, 'resume').mockImplementation(() => { throw new Error('Unexpected input read'); });
    expect(runEngineerWorkerStdio(err.stream)).toBe(1);
    expect(err.bytes().toString()).toBe('Engineer worker failed\n');
    expect(stdout).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    assertNoNativeActivity();
  });

  it.each([1, 123])('refuses even when the visible PID is %s', async pid => {
    const { createEngineerWorkerRuntime, runEngineerWorkerStdio } = await import('../src/engineer-worker-runtime.js');
    const descriptor = Object.getOwnPropertyDescriptor(process, 'pid')!;
    try {
      Object.defineProperty(process, 'pid', { ...descriptor, value: pid });
      const err = sink();
      expect(runEngineerWorkerStdio(err.stream)).toBe(1);
      expect(err.bytes().toString()).toBe('Engineer worker failed\n');
      await expect(createEngineerWorkerRuntime().execute({ args: [], cwd: '/work', env: {}, timeoutMs: 1,
        maxOutputBytes: 1, signal: new AbortController().signal })).rejects.toThrow('Engineer worker runtime unavailable');
      assertNoNativeActivity();
    } finally {
      Object.defineProperty(process, 'pid', descriptor);
    }
  });

  it('still fails when stderr throws, without leaking the exception', async () => {
    const { runEngineerWorkerStdio } = await import('../src/engineer-worker-runtime.js');
    const err = sink();
    vi.spyOn(err.stream, 'write').mockImplementation(() => { throw new Error('sensitive stderr detail'); });
    expect(runEngineerWorkerStdio(err.stream)).toBe(1);
    expect(err.bytes()).toEqual(Buffer.alloc(0));
    assertNoNativeActivity();
  });

  it('absorbs asynchronous stderr failures without forwarding their details', async () => {
    const { runEngineerWorkerStdio } = await import('../src/engineer-worker-runtime.js');
    const err = new Writable({ write(_chunk, _encoding, callback) { callback(new Error('sensitive stream failure')); } });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(runEngineerWorkerStdio(err)).toBe(1);
    await new Promise<void>(resolveResult => setImmediate(resolveResult));
    expect(stderr).not.toHaveBeenCalled();
    assertNoNativeActivity();
  });

  it('fails a genuine worker frame and cleans its private extraction without emitting protocol output', async () => {
    const { createEngineerWorkerRuntime } = await import('../src/engineer-worker-runtime.js');
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'ns-worker-runtime-test-')); roots.push(root);
    const runtime = { ...createEngineerWorkerRuntime(), workDirectory: root };
    const input = new PassThrough(), output = sink(), error = sink();
    const pending = serveEngineerWorker(input, output.stream, error.stream, runtime, 5000);
    input.end(frame());
    expect(await pending).toBe(1);
    expect(output.bytes()).toEqual(Buffer.alloc(0));
    expect(error.bytes().toString()).toBe('Engineer worker failed\n');
    expect(readdirSync(root)).toEqual([]);
    assertNoNativeActivity();
  });
});
