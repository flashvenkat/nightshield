import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DockerTestRunner, prepareDockerInput, summarizeDockerDiagnostics, type DockerTransport } from '../src/docker-test-runner.js';
import { Snapshot } from '../src/snapshot.js';
import type { IsolatedTestRunner } from '../src/verification.js';

const image = `sha256:${'a'.repeat(64)}`;
const request: Parameters<IsolatedTestRunner['run']>[0] = {
  snapshot: Snapshot.fromUntrustedFiles([]),
  timeoutMs: 120_000,
};

describe('sanitized Docker diagnostics', () => {
  it('returns only fixed labels, never arbitrary output or secret-looking text', () => {
    const labels = summarizeDockerDiagnostics('NIGHTSHIELD_DIAGNOSTIC:stage-test\n/bin/sh: 1: tsc: not found\nprivate output here');
    expect(labels).toEqual(['missing-executable:tsc', 'stage-test']);
    expect(JSON.stringify(labels)).not.toContain('private output');
  });
});

describe('Docker input preparation', () => {
  const bytes = Buffer.from('an offline archive');
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  const lock = Buffer.from(JSON.stringify({ lockfileVersion: 3, packages: {
    '': {}, 'node_modules/example': { resolved: 'https://registry.npmjs.org/example/-/example-1.0.0.tgz', integrity },
  } }));
  const snapshot = Snapshot.fromUntrustedFiles([{ path: 'package-lock.json', executable: false, content: lock }]);
  const options = () => ({ snapshot, expectedSnapshotDigest: snapshot.digest,
    expectedLockfileSha256: createHash('sha256').update(lock).digest('hex'),
    artifacts: [{ packagePath: 'node_modules/example', bytes: Buffer.from(bytes) }] });

  it('copies only verified offline bytes into a deterministic archive', () => {
    const input = options();
    const prepared = prepareDockerInput(input);
    const original = prepared.archive();
    expect(prepared.packageCount).toBe(1);
    expect(original.includes(bytes)).toBe(true);
    input.artifacts[0].bytes.fill(0);
    const copy = prepared.archive();
    original.fill(0);
    expect(prepared.archive()).toEqual(copy);
    expect(prepareDockerInput(options()).archive()).toEqual(copy);
  });

  it('requires separately authorized snapshot and lockfile digests', () => {
    expect(() => prepareDockerInput({ ...options(), expectedSnapshotDigest: 'a'.repeat(64) })).toThrow('authorized');
    expect(() => prepareDockerInput({ ...options(), expectedLockfileSha256: 'a'.repeat(64) })).toThrow('lockfile');
  });

  it('authenticates the actual bytes returned by a Snapshot subclass', () => {
    const source = options();
    class MisleadingSnapshot extends Snapshot {
      override files() {
        return [{ path: 'package-lock.json', executable: false, content: Buffer.from('substituted') }];
      }
    }
    const misleading = new MisleadingSnapshot(snapshot.files(), snapshot.digest);
    expect(() => prepareDockerInput({ ...source, snapshot: misleading })).toThrow('snapshot bytes');
  });

  it('archives the same snapshot bytes that were checked', () => {
    const source = options();
    let reads = 0;
    class ChangingSnapshot extends Snapshot {
      override files() {
        reads++;
        return reads === 1 ? snapshot.files() : [{ path: 'bad', executable: false, content: Buffer.from('bad') }];
      }
    }
    const changing = new ChangingSnapshot(snapshot.files(), snapshot.digest);
    const archive = prepareDockerInput({ ...source, snapshot: changing }).archive();
    expect(reads).toBe(1);
    expect(archive.includes(lock)).toBe(true);
    expect(archive.includes(Buffer.from('bad'))).toBe(false);
  });

  it('rejects missing, altered and extra artifacts', () => {
    expect(() => prepareDockerInput({ ...options(), artifacts: [] })).toThrow('Missing artifact');
    const altered = options();
    altered.artifacts[0].bytes[0] ^= 1;
    expect(() => prepareDockerInput(altered)).toThrow('Integrity mismatch');
    const extra = options();
    extra.artifacts.push({ packagePath: 'node_modules/extra', bytes: Buffer.from('extra') });
    expect(() => prepareDockerInput(extra)).toThrow('Extra artifact');
  });
});

describe('DockerTestRunner lifecycle', () => {
  const roots: string[] = [];
  const containerId = 'b'.repeat(64);
  const lock = Buffer.from(JSON.stringify({ name: 'probe', version: '1.0.0', lockfileVersion: 3, packages: {
    '': { name: 'probe', version: '1.0.0' },
  } }));
  const snapshot = Snapshot.fromUntrustedFiles([
    { path: 'package-lock.json', executable: false, content: lock },
    { path: 'package.json', executable: false, content: Buffer.from(JSON.stringify({ name: 'probe', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } })) },
  ]);
  const runRequest = { snapshot, timeoutMs: 30_000 };
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'nightshield-fence-'));
    roots.push(root);
    const authorization = { expectedSnapshotDigest: snapshot.digest, expectedLockfileSha256: createHash('sha256').update(lock).digest('hex'), artifacts: [], fenceDirectory: root };
    const invoke = vi.fn<DockerTransport['invoke']>(async args => {
      switch (args[0]) {
        case 'image': return { exitCode: 0, stdout: 'null\n' };
        case 'create': return { exitCode: 0, stdout: containerId + '\n' };
        case 'start': return { exitCode: 0, stdout: '' };
        case 'rm': return { exitCode: 0, stdout: containerId + '\n' };
        default: throw new Error('unexpected command');
      }
    });
    return { root, authorization, invoke, runner: new DockerTestRunner(image, { invoke }, authorization) };
  }
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  it('uses offline non-root isolation, sends only copied archive bytes, and removes before releasing the fence', async () => {
    const f = fixture();
    const result = await f.runner.run(runRequest);
    expect(result).toEqual({ exitCode: 0, timedOut: false });
    expect(f.invoke.mock.calls.map(([args]) => args[0])).toEqual(['image', 'create', 'start', 'rm']);
    const create = f.invoke.mock.calls[1][0];
    for (const flag of ['--pull=never', '--network=none', '--user=65534:65534', '--read-only', '--cap-drop=ALL', '--pids-limit=256', '--memory=1g', '--cpus=1', '--log-driver=none']) expect(create).toContain(flag);
    expect(create).toContain('/work:rw,exec,nosuid,nodev,size=512m,uid=65534,gid=65534,mode=700');
    expect(create).toContain('/tmp:rw,noexec,nosuid,nodev,size=64m,uid=65534,gid=65534,mode=700');
    expect(create).not.toContain('--mount');
    expect(create).not.toContain('-v');
    expect(create.join(' ')).toContain('npm ci --offline');
    expect(f.invoke.mock.calls[2][1]?.input?.includes(lock)).toBe(true);
    expect(f.invoke.mock.calls[3][0]).toEqual(['rm', '--force', containerId]);
    expect(readdirSync(f.root)).toEqual([]);
  });

  it.each([{ exitCode: 7, timedOut: false }, { exitCode: null, timedOut: true }])('cleans up on test result $exitCode / timeout $timedOut', async result => {
    const f = fixture();
    f.invoke.mockImplementation(async args => args[0] === 'start' ? { ...result, stdout: '' } :
      args[0] === 'image' ? { exitCode: 0, stdout: 'null' } : { exitCode: 0, stdout: containerId });
    await expect(f.runner.run(runRequest)).resolves.toEqual(result);
    expect(f.invoke.mock.calls.at(-1)?.[0][0]).toBe('rm');
    expect(readdirSync(f.root)).toEqual([]);
  });

  it('removes on a start transport exception', async () => {
    const f = fixture();
    f.invoke.mockImplementation(async args => {
      if (args[0] === 'start') throw new Error('start failed');
      return { exitCode: 0, stdout: args[0] === 'image' ? 'null' : containerId };
    });
    await expect(f.runner.run(runRequest)).rejects.toThrow('start failed');
    expect(f.invoke.mock.calls.at(-1)?.[0][0]).toBe('rm');
    expect(readdirSync(f.root)).toEqual([]);
  });

  it.each(['timeout', 'nonzero', 'invalid-id', 'throw'])('retains a durable fence on ambiguous create: %s', async kind => {
    const f = fixture();
    f.invoke.mockImplementation(async args => {
      if (args[0] === 'image') return { exitCode: 0, stdout: 'null' };
      if (kind === 'throw') throw new Error('lost response');
      return { exitCode: kind === 'nonzero' ? 1 : 0, stdout: kind === 'invalid-id' ? 'bad' : containerId, timedOut: kind === 'timeout' };
    });
    await expect(f.runner.run(runRequest)).rejects.toThrow();
    expect(f.invoke.mock.calls.map(([args]) => args[0])).toEqual(['image', 'create']);
    expect(readdirSync(f.root)).toEqual(['nightshield-docker.fence']);
    const next = new DockerTestRunner(image, { invoke: f.invoke }, f.authorization);
    f.invoke.mockClear();
    await expect(next.run(runRequest)).rejects.toThrow('manual reconciliation');
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it.each(['timeout', 'nonzero', 'invalid-id', 'throw'])('retains the fence on ambiguous removal: %s', async kind => {
    const f = fixture();
    f.invoke.mockImplementation(async args => {
      if (args[0] === 'rm') {
        if (kind === 'throw') throw new Error('lost response');
        return { exitCode: kind === 'nonzero' ? 1 : 0, stdout: kind === 'invalid-id' ? 'bad' : containerId, timedOut: kind === 'timeout' };
      }
      return { exitCode: 0, stdout: args[0] === 'image' ? 'null' : containerId };
    });
    await expect(f.runner.run(runRequest)).rejects.toThrow();
    expect(readdirSync(f.root)).toEqual(['nightshield-docker.fence']);
    f.invoke.mockClear();
    await expect(f.runner.run(runRequest)).rejects.toThrow('manual reconciliation');
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it('prevents a concurrent runner from reaching Docker while the fence is held', async () => {
    const f = fixture();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    f.invoke.mockImplementation(async args => {
      if (args[0] === 'start') { entered(); await blocked; }
      return { exitCode: 0, stdout: args[0] === 'image' ? 'null' : containerId };
    });
    const first = f.runner.run(runRequest);
    await started;
    const secondInvoke = vi.fn<DockerTransport['invoke']>();
    const second = new DockerTestRunner(image, { invoke: secondInvoke }, f.authorization);
    try {
      await expect(second.run(runRequest)).rejects.toThrow('manual reconciliation');
      expect(secondInvoke).not.toHaveBeenCalled();
    } finally { release(); }
    await expect(first).resolves.toEqual({ exitCode: 0, timedOut: false });
  });

  it('releases the fence when image inspection fails before create', async () => {
    const f = fixture();
    f.invoke.mockResolvedValue({ exitCode: 0, stdout: '{"/volume":{}}' });
    await expect(f.runner.run(runRequest)).rejects.toThrow('no declared volumes');
    expect(f.invoke).toHaveBeenCalledOnce();
    expect(readdirSync(f.root)).toEqual([]);
  });

  it('releases the fence if image inspection throws before create', async () => {
    const f = fixture();
    f.invoke.mockRejectedValue(new Error('inspect failed'));
    await expect(f.runner.run(runRequest)).rejects.toThrow('inspect failed');
    expect(readdirSync(f.root)).toEqual([]);
  });

  it('rejects untrusted inputs and unsafe fence directories before Docker', async () => {
    const f = fixture();
    await expect(f.runner.run({ ...runRequest, snapshot: Snapshot.fromUntrustedFiles([]) })).rejects.toThrow();
    await expect(f.runner.run({ ...runRequest, timeoutMs: 0 })).rejects.toThrow();
    chmodSync(f.root, 0o755);
    await expect(f.runner.run(runRequest)).rejects.toThrow('Private fence');
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it.runIf(Boolean(process.env.NIGHTSHIELD_TEST_DOCKER_IMAGE))('runs a real local image without network or host mounts', async () => {
    const f = fixture();
    const runner = new DockerTestRunner(process.env.NIGHTSHIELD_TEST_DOCKER_IMAGE!, undefined, f.authorization);
    await expect(runner.run(runRequest)).resolves.toEqual({ exitCode: 0, timedOut: false });
    expect(readdirSync(f.root)).toEqual([]);
  }, 45_000);
});

describe('DockerTestRunner fail-closed boundary', () => {
  it.each(['node:latest', 'node@sha256:' + 'a'.repeat(64), 'sha256:abcd', `sha256:${'A'.repeat(64)}`])(
    'rejects non-local or malformed image ID %s without contacting Docker',
    (invalid) => {
      const invoke = vi.fn();
      expect(() => new DockerTestRunner(invalid, { invoke })).toThrow('immutable local image SHA256');
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it('refuses execution before Docker is contacted when snapshot and dependencies are not proven', async () => {
    const invoke = vi.fn();
    const runner = new DockerTestRunner(image, { invoke });
    await expect(runner.run(request)).rejects.toThrow('verified repository snapshot and offline dependencies');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('never forwards snapshot data to Docker while unavailable', async () => {
    const invoke = vi.fn();
    const runner = new DockerTestRunner(image, { invoke });
    await expect(runner.run(request)).rejects.toThrow('unavailable');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('rejects without starting a container even for an expired timeout', async () => {
    const invoke = vi.fn();
    const runner = new DockerTestRunner(image, { invoke });
    await expect(runner.run({ ...request, timeoutMs: 0 })).rejects.toThrow('unavailable');
    expect(invoke).not.toHaveBeenCalled();
  });
});
