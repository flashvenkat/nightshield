import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareEngineerInput } from '../src/engineer-container.js';
import { EngineerDockerWorker, TrustedEngineerImage, TrustedEngineerIpc, type EngineerDockerTransport } from '../src/engineer-docker.js';
import { Snapshot } from '../src/snapshot.js';

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));

const imageDigest = `sha256:${'a'.repeat(64)}`;
const image = () => TrustedEngineerImage.fromTrustedLocalDigest(imageDigest);
const id = 'b'.repeat(64);
const safeConfig = Buffer.from('{"env":null,"volumes":null}\n');
const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const outputFrame = (output: Uint8Array) => {
  const header = Buffer.alloc(12);
  header.write('NSEOUT01');
  header.writeUInt32BE(output.byteLength, 8);
  return Buffer.concat([header, output]);
};
const ok = (stdout: Buffer | string) => ({ exitCode: 0, stdout: Buffer.from(stdout) });
const preparedInput = () => {
  const snapshot = Snapshot.fromUntrustedFiles([{ path: 'src/main.ts', executable: false, content: Buffer.from('original contents') }]);
  const prompt = Buffer.from('Repair only the authorized file.');
  return prepareEngineerInput({ snapshot, expectedSnapshotDigest: snapshot.digest, prompt, expectedPromptSha256: digest(prompt), authorizedPath: 'src/main.ts' });
};

const roots: string[] = [];
const servers: Server[] = [];
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'nsw-'));
  roots.push(root);
  const fenceDirectory = join(root, 'f');
  const ipcDirectory = join(root, 'i');
  mkdirSync(fenceDirectory, { mode: 0o700 });
  mkdirSync(ipcDirectory, { mode: 0o700 });
  const socketPath = join(ipcDirectory, 'nightshield-provider.sock');
  const server = createServer(); // Local inert fake: no connections, Docker, models, or credentials.
  servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  chmodSync(socketPath, 0o600);
  const capability = () => TrustedEngineerIpc.fromTrustedWorkerSocket(socketPath);
  const candidate = Buffer.from([0, 255, 0x61, 0x0a, 0x80]);
  const invoke = vi.fn<EngineerDockerTransport['invoke']>(async (args) => {
    if (args[0] === 'image') return ok(safeConfig);
    if (args[0] === 'create' || args[0] === 'rm') return ok(id + '\n');
    if (args[0] === 'start') return ok(outputFrame(candidate));
    throw new Error('Unexpected command');
  });
  const worker = (ipc = capability(), transport: EngineerDockerTransport = { invoke }) => new EngineerDockerWorker({ image: image(), ipc, fenceDirectory, transport });
  return { root, fenceDirectory, ipcDirectory, socketPath, capability, candidate, invoke, worker };
}

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  mocks.spawn.mockReset();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('isolated engineer Docker lifecycle', () => {
  it('transfers an exact v1 request, returns only framed untrusted bytes, and holds the fence through removal', async () => {
    const f = await fixture();
    const prepared = preparedInput();
    const expectedArchive = prepared.snapshotArchive();
    const expectedPrompt = prepared.prompt();
    f.invoke.mockImplementation(async (args, options) => {
      const marker = readFileSync(join(f.fenceDirectory, 'nightshield-docker.fence', 'container'), 'utf8');
      expect(marker).toMatch(/^nightshield-[0-9a-f]{32}\n$/);
      if (args[0] === 'image') return ok(safeConfig);
      if (args[0] === 'create') { expect(args[args.indexOf('--name') + 1]).toBe(marker.trim()); return ok(id + '\n'); }
      if (args[0] === 'rm') { expect(args).toEqual(['rm', '--force', id]); return ok(id + '\n'); }
      expect(args).toEqual(['start', '--attach', '--interactive', id]);
      const input = options.input!;
      expect(input.subarray(0, 8).toString()).toBe('NSEIN001');
      const archiveLength = input.readUInt32BE(8);
      const promptLength = input.readUInt32BE(12);
      const pathLength = input.readUInt32BE(16);
      expect(input.length).toBe(20 + archiveLength + promptLength + pathLength);
      expect(input.subarray(20, 20 + archiveLength)).toEqual(expectedArchive);
      expect(input.subarray(20 + archiveLength, 20 + archiveLength + promptLength)).toEqual(expectedPrompt);
      expect(input.subarray(20 + archiveLength + promptLength).toString()).toBe('src/main.ts');
      return ok(outputFrame(f.candidate));
    });
    const result = await f.worker().run(prepared, 20_000);
    expect(result.untrustedOutput).toEqual(f.candidate);
    expect(result.untrustedOutput).not.toBe(f.candidate);
    expect(f.invoke.mock.calls.map(([args]) => args[0])).toEqual(['image', 'create', 'start', 'rm']);
    expect(readdirSync(f.fenceDirectory)).toEqual([]);
    const create = f.invoke.mock.calls[1][0];
    for (const flag of ['--pull=never', '--interactive', '--network=none', '--ipc=private', '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=512m', '--memory-swap=512m', '--cpus=1',
      '--log-driver=none', '--no-healthcheck', '--workdir=/work', '--runtime=runc', `--user=${process.getuid!()}:${process.getgid!()}`]) expect(create).toContain(flag);
    expect(create.filter(arg => arg === '--mount')).toHaveLength(1);
    expect(create[create.indexOf('--mount') + 1]).toBe(`type=bind,src=${f.socketPath},dst=/run/nightshield-provider.sock,readonly`);
    expect(create.filter(arg => arg === '--tmpfs')).toHaveLength(1);
    expect(create[create.indexOf('--tmpfs') + 1]).toBe(`/work:rw,noexec,nosuid,nodev,size=128m,uid=${process.getuid!()},gid=${process.getgid!()},mode=700`);
    expect(create.slice(create.indexOf('--entrypoint'))).toEqual(['--entrypoint', '/usr/bin/env', imageDigest, '-i', '/opt/nightshield/engineer-worker-v1', '--stdio', '--ipc-socket', '/run/nightshield-provider.sock']);
    expect(create).not.toContain('--env');
    expect(create).not.toContain('-v');
    expect(f.invoke.mock.calls[2][1].maxOutputBytes).toBe(1024 * 1024 + 12);
    expect(f.invoke.mock.calls[3][1].timeoutMs).toBe(10_000);
  });

  it('freezes the exact prepared bytes before the first Docker await', async () => {
    const f = await fixture();
    const prepared = preparedInput();
    const archive = prepared.snapshotArchive();
    const prompt = prepared.prompt();
    const lookalike = { ...prepared, snapshotArchive: () => archive, prompt: () => prompt };
    f.invoke.mockImplementation(async (args, options) => {
      if (args[0] === 'image') { archive.fill(0); prompt.fill(0); return ok(safeConfig); }
      if (args[0] === 'create' || args[0] === 'rm') return ok(id);
      expect(options.input!.includes(Buffer.from('original contents'))).toBe(true);
      expect(options.input!.includes(Buffer.from('Repair only the authorized file.'))).toBe(true);
      return ok(outputFrame(f.candidate));
    });
    await expect(f.worker().run(lookalike, 20_000)).resolves.toHaveProperty('untrustedOutput');
  });

  it.each(['timeout', 'nonzero', 'invalid-id', 'oversized', 'throw'])('retains a durable fence on ambiguous create: %s', async kind => {
    const f = await fixture();
    f.invoke.mockImplementation(async args => {
      if (args[0] === 'image') return ok(safeConfig);
      if (kind === 'throw') throw new Error('sensitive transport details');
      if (kind === 'timeout') return { ...ok(id), timedOut: true };
      if (kind === 'nonzero') return { ...ok(id), exitCode: 1 };
      return ok(kind === 'invalid-id' ? 'invalid' : 'a'.repeat(257));
    });
    await expect(f.worker().run(preparedInput(), 20_000)).rejects.toThrow('create ambiguous');
    expect(f.invoke.mock.calls.map(([args]) => args[0])).toEqual(['image', 'create']);
    expect(readFileSync(join(f.fenceDirectory, 'nightshield-docker.fence', 'container'), 'utf8')).toMatch(/^nightshield-[a-f0-9]{32}\n$/);
    f.invoke.mockClear();
    await expect(f.worker().run(preparedInput(), 20_000)).rejects.toThrow('manual reconciliation');
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it.each(['timeout', 'nonzero', 'wrong-id', 'oversized', 'throw'])('retains the fence on ambiguous removal: %s', async kind => {
    const f = await fixture();
    f.invoke.mockImplementation(async args => {
      if (args[0] === 'image') return ok(safeConfig);
      if (args[0] === 'create') return ok(id);
      if (args[0] === 'start') return ok(outputFrame(f.candidate));
      if (kind === 'throw') throw new Error('sensitive transport details');
      if (kind === 'timeout') return { ...ok(id), timedOut: true };
      if (kind === 'nonzero') return { ...ok(id), exitCode: 1 };
      return ok(kind === 'wrong-id' ? 'c'.repeat(64) : 'a'.repeat(257));
    });
    await expect(f.worker().run(preparedInput(), 20_000)).rejects.toThrow('removal ambiguous');
    expect(readdirSync(f.fenceDirectory)).toEqual(['nightshield-docker.fence']);
    f.invoke.mockClear();
    await expect(f.worker().run(preparedInput(), 20_000)).rejects.toThrow('manual reconciliation');
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it.each(['timeout', 'nonzero', 'transport error', 'bad magic', 'truncated', 'trailing', 'oversized', 'missing output'])('cleans up and returns no candidate after start failure: %s', async kind => {
    const f = await fixture();
    f.invoke.mockImplementation(async args => {
      if (args[0] === 'image') return ok(safeConfig);
      if (args[0] === 'create' || args[0] === 'rm') return ok(id);
      if (kind === 'transport error') throw new Error('secret output should not escape');
      if (kind === 'timeout') return { ...ok(outputFrame(f.candidate)), timedOut: true };
      if (kind === 'nonzero') return { ...ok(outputFrame(f.candidate)), exitCode: 1 };
      if (kind === 'bad magic') return ok(Buffer.from('not-magic-123'));
      if (kind === 'truncated') return ok(outputFrame(f.candidate).subarray(0, 13));
      if (kind === 'trailing') return ok(Buffer.concat([outputFrame(f.candidate), Buffer.from([0])]));
      if (kind === 'oversized') return ok(Buffer.alloc(1024 * 1024 + 13));
      return ok(Buffer.alloc(0));
    });
    await expect(f.worker().run(preparedInput(), 20_000)).rejects.toThrow(/Worker (timed out|execution failed)|Invalid worker output frame/);
    expect(f.invoke.mock.calls.at(-1)![0]).toEqual(['rm', '--force', id]);
    expect(readdirSync(f.fenceDirectory)).toEqual([]);
  });

  it('accepts exactly one mebibyte of binary output and no UTF-8 assumptions', async () => {
    const f = await fixture();
    const bytes = Buffer.alloc(1024 * 1024, 255);
    f.invoke.mockImplementation(async args => args[0] === 'start' ? ok(outputFrame(bytes)) : ok(args[0] === 'image' ? safeConfig : id));
    const output = await f.worker().run(preparedInput(), 20_000);
    expect(output.untrustedOutput.equals(bytes)).toBe(true);
  });

  it.each([
    '{"env":["PATH=/bin"],"volumes":null}',
    '{"env":null,"volumes":{"/work":{}}}',
    '{"env":{},"volumes":null}',
    '{"env":null,"volumes":[]}',
    '{"env":null,"volumes":null,"extra":1}',
    'garbage',
  ])('rejects an unsafe or malformed image config before create: %s', async config => {
    const f = await fixture();
    f.invoke.mockResolvedValue(ok(config));
    await expect(f.worker().run(preparedInput(), 20_000)).rejects.toThrow('no declared environment or volumes');
    expect(f.invoke.mock.calls.map(([args]) => args[0])).toEqual(['image']);
    expect(readdirSync(f.fenceDirectory)).toEqual([]);
  });

  it.each(['throw', 'timeout', 'nonzero', 'oversized'])('releases the fence when image inspect fails: %s', async kind => {
    const f = await fixture();
    f.invoke.mockImplementation(async () => {
      if (kind === 'throw') throw new Error('secret daemon response');
      if (kind === 'timeout') return { ...ok(safeConfig), timedOut: true };
      if (kind === 'nonzero') return { ...ok(safeConfig), exitCode: 1 };
      return ok('a'.repeat(8193));
    });
    await expect(f.worker().run(preparedInput(), 20_000)).rejects.toThrow('image inspection failed');
    expect(f.invoke).toHaveBeenCalledOnce();
    expect(readdirSync(f.fenceDirectory)).toEqual([]);
  });

  it('prevents concurrent workers, including one using a distinct IPC capability, from contacting Docker', async () => {
    const a = await fixture();
    const b = await fixture();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    a.invoke.mockImplementation(async args => {
      if (args[0] === 'start') { entered(); await blocked; return ok(outputFrame(a.candidate)); }
      return ok(args[0] === 'image' ? safeConfig : id);
    });
    const first = a.worker().run(preparedInput(), 20_000);
    await started;
    try {
      const second = new EngineerDockerWorker({ image: image(), ipc: b.capability(), fenceDirectory: a.fenceDirectory, transport: { invoke: b.invoke } });
      await expect(second.run(preparedInput(), 20_000)).rejects.toThrow('manual reconciliation');
      expect(b.invoke).not.toHaveBeenCalled();
    } finally { release(); }
    await expect(first).resolves.toEqual({ untrustedOutput: a.candidate });
    expect(readdirSync(a.fenceDirectory)).toEqual([]);
  });

  it('consumes each explicit socket capability at most once', async () => {
    const f = await fixture();
    const capability = f.capability();
    await f.worker(capability).run(preparedInput(), 20_000);
    f.invoke.mockClear();
    await expect(f.worker(capability).run(preparedInput(), 20_000)).rejects.toThrow('already used');
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it('rejects invalid time, input and trust objects before Docker', async () => {
    const f = await fixture();
    for (const time of [0, -1, 0.1, 120_001, NaN, Infinity]) {
      await expect(f.worker().run(preparedInput(), time)).rejects.toThrow('timeout');
    }
    const prepared = preparedInput();
    for (const bad of [
      { ...prepared, authorizedPath: 'src/../bad.ts' },
      { ...prepared, authorizedPath: 'src/bad.ts\n' },
      { ...prepared, snapshotArchive: () => Buffer.alloc(1023) },
      { ...prepared, snapshotArchive: () => Buffer.alloc(80 * 1024 * 1024 + 1) },
      { ...prepared, prompt: () => Buffer.alloc(0) },
      { ...prepared, prompt: () => Buffer.alloc(65537) },
    ]) await expect(f.worker().run(bad, 20_000)).rejects.toThrow();
    expect(() => new EngineerDockerWorker({ image: imageDigest as unknown as TrustedEngineerImage, ipc: f.capability(), fenceDirectory: f.fenceDirectory })).toThrow('authorization');
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it.each(['node:latest', `node@${imageDigest}`, 'sha256:abcd', `sha256:${'A'.repeat(64)}`])('rejects a non-local or malformed trusted image ID %s', value => {
    expect(() => TrustedEngineerImage.fromTrustedLocalDigest(value)).toThrow('immutable local image');
  });

  it.each(['/tmp/../tmp/nightshield-provider.sock', '/tmp/a,readonly/nightshield-provider.sock', '/tmp/a"b/nightshield-provider.sock', '/tmp/docker.sock', 'relative/nightshield-provider.sock'])('rejects unsafe or non-capability mount paths %s', path => {
    expect(() => TrustedEngineerIpc.fromTrustedWorkerSocket(path)).toThrow('IPC socket path');
  });

  it('requires a private real directory and an owner-only socket, not files or symlinks', async () => {
    const f = await fixture();
    chmodSync(f.socketPath, 0o660);
    await expect(f.worker().run(preparedInput(), 20_000)).rejects.toThrow('owner-only');
    chmodSync(f.socketPath, 0o600);
    chmodSync(f.ipcDirectory, 0o755);
    await expect(f.worker().run(preparedInput(), 20_000)).rejects.toThrow('owner-only');
    chmodSync(f.ipcDirectory, 0o700);
    chmodSync(f.fenceDirectory, 0o755);
    await expect(f.worker().run(preparedInput(), 20_000)).rejects.toThrow('Private directory');
    chmodSync(f.fenceDirectory, 0o700);
    const fakeDir = join(f.root, 'fake');
    mkdirSync(fakeDir, { mode: 0o700 });
    const fakeSocket = join(fakeDir, 'nightshield-provider.sock');
    writeFileSync(fakeSocket, 'not a socket', { mode: 0o600 });
    await expect(f.worker(TrustedEngineerIpc.fromTrustedWorkerSocket(fakeSocket)).run(preparedInput(), 20_000)).rejects.toThrow('owner-only');
    rmSync(fakeSocket);
    symlinkSync(f.socketPath, fakeSocket);
    await expect(f.worker(TrustedEngineerIpc.fromTrustedWorkerSocket(fakeSocket)).run(preparedInput(), 20_000)).rejects.toThrow('owner-only');
    expect(f.invoke).not.toHaveBeenCalled();
  });
});

/** A fake child process only: the real Docker executable is never started. */
function fakeChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill: vi.fn(() => true) });
  const input: Buffer[] = [];
  stdin.on('data', chunk => input.push(Buffer.from(chunk)));
  return { child, stdin, stdout, input };
}

describe('fixed local Docker CLI (mocked child process)', () => {
  it('uses a fixed executable, explicitly replaces the environment, and transports raw framed bytes', async () => {
    const f = await fixture();
    const children: ReturnType<typeof fakeChild>[] = [];
    vi.stubEnv('DOCKER_HOST', 'tcp://attacker.invalid:2375');
    vi.stubEnv('DOCKER_CONTEXT', 'attacker');
    vi.stubEnv('HTTP_PROXY', 'http://attacker.invalid');
    vi.stubEnv('SECRET_SAMPLE', 'never-forward');
    mocks.spawn.mockImplementation((_executable: string, args: string[]) => {
      const process = fakeChild();
      children.push(process);
      const response = args[0] === 'image' ? safeConfig : args[0] === 'start' ? outputFrame(f.candidate) : Buffer.from(id + '\n');
      process.stdin.on('finish', () => { process.stdout.write(response); process.child.emit('close', 0); });
      return process.child;
    });
    const worker = new EngineerDockerWorker({ image: image(), ipc: f.capability(), fenceDirectory: f.fenceDirectory });
    await expect(worker.run(preparedInput(), 20_000)).resolves.toEqual({ untrustedOutput: f.candidate });
    expect(mocks.spawn).toHaveBeenCalledTimes(4);
    for (const [executable, , options] of mocks.spawn.mock.calls) {
      expect(executable).toBe('/usr/bin/docker');
      expect(options).toEqual({ env: { PATH: '/dev/null', HOME: '/dev/null', DOCKER_CONFIG: '/dev/null' }, stdio: ['pipe', 'pipe', 'ignore'] });
      expect(JSON.stringify(options)).not.toMatch(/attacker|never-forward/);
    }
    expect(mocks.spawn.mock.calls.map(call => call[1][0])).toEqual(['image', 'create', 'start', 'rm']);
    expect(Buffer.concat(children[2].input).subarray(0, 8).toString()).toBe('NSEIN001');
    expect(readdirSync(f.fenceDirectory)).toEqual([]);
  });

  it('kills and settles a hung Docker CLI at the deadline without leaking output', async () => {
    const f = await fixture();
    const process = fakeChild();
    mocks.spawn.mockReturnValue(process.child);
    vi.useFakeTimers();
    const worker = new EngineerDockerWorker({ image: image(), ipc: f.capability(), fenceDirectory: f.fenceDirectory });
    const assertion = expect(worker.run(preparedInput(), 25)).rejects.toThrow('image inspection failed');
    await vi.advanceTimersByTimeAsync(30);
    await assertion;
    expect(process.child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(readdirSync(f.fenceDirectory)).toEqual([]);
  });

  it('kills the CLI on stdout overflow before it can create a container', async () => {
    const f = await fixture();
    const process = fakeChild();
    mocks.spawn.mockReturnValue(process.child);
    process.stdin.on('finish', () => { process.stdout.write(Buffer.alloc(8193, 0x41)); });
    const worker = new EngineerDockerWorker({ image: image(), ipc: f.capability(), fenceDirectory: f.fenceDirectory });
    await expect(worker.run(preparedInput(), 20_000)).rejects.toThrow('image inspection failed');
    expect(process.child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(readdirSync(f.fenceDirectory)).toEqual([]);
  });

  it('kills a failed stdin transport, removes the created container, and suppresses error details', async () => {
    const f = await fixture();
    const children: ReturnType<typeof fakeChild>[] = [];
    mocks.spawn.mockImplementation((_executable: string, args: string[]) => {
      const process = fakeChild();
      children.push(process);
      process.stdin.on('finish', () => {
        if (args[0] === 'start') process.stdin.emit('error', new Error('secret pipe failure'));
        else { process.stdout.write(args[0] === 'image' ? safeConfig : Buffer.from(id)); process.child.emit('close', 0); }
      });
      return process.child;
    });
    const worker = new EngineerDockerWorker({ image: image(), ipc: f.capability(), fenceDirectory: f.fenceDirectory });
    await expect(worker.run(preparedInput(), 20_000)).rejects.toThrow('Worker execution failed');
    expect(children[2].child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(mocks.spawn.mock.calls.map(call => call[1][0])).toEqual(['image', 'create', 'start', 'rm']);
    expect(readdirSync(f.fenceDirectory)).toEqual([]);
  });
});
