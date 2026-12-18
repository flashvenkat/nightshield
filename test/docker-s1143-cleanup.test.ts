import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DockerTestRunner, type DockerTransport } from '../src/docker-test-runner.js';
import { prepareEngineerInput } from '../src/engineer-container.js';
import { EngineerDockerWorker, TrustedEngineerImage, TrustedEngineerIpc, type EngineerDockerTransport } from '../src/engineer-docker.js';
import { Snapshot } from '../src/snapshot.js';

const imageDigest = `sha256:${'a'.repeat(64)}`;
const containerId = 'b'.repeat(64);
const safeConfig = Buffer.from('{"env":null,"volumes":null}\n');
const sha256 = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');

const roots: string[] = [];
const servers: Server[] = [];

function makePrivateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ns-s1143-test-'));
  chmodSync(dir, 0o700);
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) await new Promise<void>(resolve => srv.close(() => resolve()));
  }
  while (roots.length > 0) {
    const dir = roots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('DockerTestRunner exception propagation and fence retention (S1143)', () => {
  const pkgBytes = Buffer.from('an offline archive');
  const integrity = `sha512-${createHash('sha512').update(pkgBytes).digest('base64')}`;
  const lock = Buffer.from(
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {},
        'node_modules/example': { resolved: 'https://registry.npmjs.org/example/-/example-1.0.0.tgz', integrity },
      },
    })
  );
  const snapshot = Snapshot.fromUntrustedFiles([{ path: 'package-lock.json', executable: false, content: lock }]);
  const authFor = (fenceDirectory: string) => ({
    expectedSnapshotDigest: snapshot.digest,
    expectedLockfileSha256: sha256(lock),
    artifacts: [{ packagePath: 'node_modules/example', bytes: Buffer.from(pkgBytes) }],
    fenceDirectory,
  });

  it('cleans up fence and propagates original start error when rm --force succeeds', async () => {
    const fenceDir = makePrivateDir();
    const transport: DockerTransport = {
      invoke: vi.fn(async args => {
        if (args[0] === 'image') return { exitCode: 0, timedOut: false, stdout: 'null\n' };
        if (args[0] === 'create' || args[0] === 'rm') return { exitCode: 0, timedOut: false, stdout: `${containerId}\n` };
        if (args[0] === 'start') throw new Error('start transport crashed');
        throw new Error('unexpected');
      }),
    };
    const runner = new DockerTestRunner(imageDigest, transport, authFor(fenceDir));
    await expect(runner.run({ snapshot, timeoutMs: 30_000 })).rejects.toThrow('start transport crashed');
    expect(readdirSync(fenceDir)).toEqual([]);
  });

  it('retains fence and throws removal-ambiguous when both start and rm --force fail', async () => {
    const fenceDir = makePrivateDir();
    const transport: DockerTransport = {
      invoke: vi.fn(async args => {
        if (args[0] === 'image') return { exitCode: 0, timedOut: false, stdout: 'null\n' };
        if (args[0] === 'create') return { exitCode: 0, timedOut: false, stdout: `${containerId}\n` };
        if (args[0] === 'start') throw new Error('start transport crashed');
        if (args[0] === 'rm') throw new Error('rm timed out');
        throw new Error('unexpected');
      }),
    };
    const runner = new DockerTestRunner(imageDigest, transport, authFor(fenceDir));
    await expect(runner.run({ snapshot, timeoutMs: 30_000 })).rejects.toThrow(
      'Docker removal ambiguous; fence retained for manual reconciliation'
    );
    expect(readdirSync(fenceDir)).toEqual(['nightshield-docker.fence']);
  });
});

describe('EngineerDockerWorker exception propagation and fence retention (S1143)', () => {
  const preparedInput = () => {
    const snapshot = Snapshot.fromUntrustedFiles([
      { path: 'src/main.ts', executable: false, content: Buffer.from('original contents') },
    ]);
    const prompt = Buffer.from('Repair only the authorized file.');
    return prepareEngineerInput({
      snapshot,
      expectedSnapshotDigest: snapshot.digest,
      prompt,
      expectedPromptSha256: sha256(prompt),
      authorizedPath: 'src/main.ts',
    });
  };

  async function makeWorker(invoke: EngineerDockerTransport['invoke']) {
    const root = makePrivateDir();
    const fenceDir = join(root, 'f');
    const ipcDir = join(root, 'i');
    mkdirSync(fenceDir, { mode: 0o700 });
    mkdirSync(ipcDir, { mode: 0o700 });
    const socketPath = join(ipcDir, 'nightshield-provider.sock');
    const server = createServer();
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    chmodSync(socketPath, 0o600);
    const worker = new EngineerDockerWorker({
      image: TrustedEngineerImage.fromTrustedLocalDigest(imageDigest),
      ipc: TrustedEngineerIpc.fromTrustedWorkerSocket(socketPath),
      fenceDirectory: fenceDir,
      transport: { invoke },
    });
    return { worker, fenceDir };
  }

  it('cleans up fence and propagates Worker execution failed when rm --force succeeds', async () => {
    const { worker, fenceDir } = await makeWorker(async args => {
      if (args[0] === 'image') return { exitCode: 0, stdout: safeConfig };
      if (args[0] === 'create' || args[0] === 'rm') return { exitCode: 0, stdout: Buffer.from(`${containerId}\n`) };
      if (args[0] === 'start') throw new Error('container start failed');
      throw new Error('unexpected');
    });
    await expect(worker.run(preparedInput(), 30_000)).rejects.toThrow('Worker execution failed');
    expect(readdirSync(fenceDir)).toEqual([]);
  });

  it('retains fence on ambiguous rm --force and blocks subsequent execution', async () => {
    const { worker, fenceDir } = await makeWorker(async args => {
      if (args[0] === 'image') return { exitCode: 0, stdout: safeConfig };
      if (args[0] === 'create') return { exitCode: 0, stdout: Buffer.from(`${containerId}\n`) };
      if (args[0] === 'start') throw new Error('container start failed');
      if (args[0] === 'rm') return { exitCode: 1, stdout: Buffer.alloc(0) };
      throw new Error('unexpected');
    });
    await expect(worker.run(preparedInput(), 30_000)).rejects.toThrow(
      'Docker removal ambiguous; fence retained for manual reconciliation'
    );
    expect(readdirSync(fenceDir)).toEqual(['nightshield-docker.fence']);
    const worker2 = new EngineerDockerWorker({
      image: TrustedEngineerImage.fromTrustedLocalDigest(imageDigest),
      ipc: TrustedEngineerIpc.fromTrustedWorkerSocket(join(fenceDir, '..', 'i', 'nightshield-provider.sock')),
      fenceDirectory: fenceDir,
      transport: {
        invoke: async () => {
          throw new Error('should not execute while fence exists');
        },
      },
    });
    await expect(worker2.run(preparedInput(), 30_000)).rejects.toThrow(
      'Docker fence exists or cannot be acquired; manual reconciliation required'
    );
  });
});
