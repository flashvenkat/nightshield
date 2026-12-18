import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createOfflineRunner, createOfflineRunnerFromCache } from '../src/offline-runner.js';
import { Snapshot } from '../src/snapshot.js';
import type { DockerTransport } from '../src/docker-test-runner.js';

const image = `sha256:${'a'.repeat(64)}`;
const id = 'b'.repeat(64);
const lockfile = JSON.stringify({ lockfileVersion: 3, packages: { '': {} } });
const digest = createHash('sha256').update(lockfile).digest('hex');
const snapshot = Snapshot.fromUntrustedFiles([{ path: 'package-lock.json', executable: false, content: Buffer.from(lockfile) }]);

describe('offline runner binding', () => {
  it('binds the verifier snapshot and authorized lockfile to the Docker runner', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'nightshield-runner-binding-'));
    const invoke = vi.fn<DockerTransport['invoke']>(async args => ({ exitCode: 0, stdout: args[0] === 'image' ? 'null' : id }));
    try {
      const runner = createOfflineRunner({ image, lockfile, expectedLockfileSha256: digest, artifacts: [], fenceDirectory: directory, transport: { invoke } });
      await expect(runner.run({ snapshot, timeoutMs: 120_000 })).resolves.toEqual({ exitCode: 0, timedOut: false });
      expect(invoke.mock.calls.map(([args]) => args[0])).toEqual(['image', 'create', 'start', 'rm']);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it('does not inspect a cache for an unauthorized lockfile', () => {
    expect(() => createOfflineRunnerFromCache({ image, lockfile, expectedLockfileSha256: 'a'.repeat(64), cachePath: '/missing', fenceDirectory: '/tmp' })).toThrow('Authorized baseline lockfile');
  });
  it('rejects an unauthorized lockfile before using Docker', () => {
    const invoke = vi.fn<DockerTransport['invoke']>();
    expect(() => createOfflineRunner({ image, lockfile, expectedLockfileSha256: 'a'.repeat(64), artifacts: [], fenceDirectory: '/tmp', transport: { invoke } })).toThrow('Authorized baseline lockfile');
    expect(invoke).not.toHaveBeenCalled();
  });
  it('rejects a snapshot with a changed lockfile before using Docker', async () => {
    const invoke = vi.fn<DockerTransport['invoke']>();
    const runner = createOfflineRunner({ image, lockfile, expectedLockfileSha256: digest, artifacts: [], fenceDirectory: '/tmp', transport: { invoke } });
    const changed = Snapshot.fromUntrustedFiles([{ path: 'package-lock.json', executable: false, content: Buffer.from('{}') }]);
    await expect(runner.run({ snapshot: changed, timeoutMs: 120_000 })).rejects.toThrow('lockfile');
    expect(invoke).not.toHaveBeenCalled();
  });
});
