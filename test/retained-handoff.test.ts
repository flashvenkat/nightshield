import { execFileSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectAndVerifyRetainedCandidate, verifyRetainedCandidate } from '../src/retained-handoff.js';
import { Snapshot } from '../src/snapshot.js';

const dirs: string[] = [];
function fixture() {
  const repository = mkdtempSync(join(tmpdir(), 'retained-handoff-'));
  dirs.push(repository);
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repository, stdio: 'ignore' });
  git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
  mkdirSync(join(repository, 'src')); mkdirSync(join(repository, 'test'));
  writeFileSync(join(repository, 'src/a.ts'), 'export const value = 1;\n');
  writeFileSync(join(repository, 'test/a.test.ts'), 'test();\n');
  git('add', '.'); git('commit', '-qm', 'baseline');
  const baselineCommit = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim();
  const base = Snapshot.fromUntrustedFiles([
    { path: 'src/a.ts', executable: false, content: Buffer.from('export const value = 1;\n') },
    { path: 'test/a.test.ts', executable: false, content: Buffer.from('test();\n') },
  ]);
  const run = vi.fn().mockResolvedValue({ exitCode: 0, timedOut: false });
  return { repository, baselineCommit, base, baseDigest: base.digest, authorizedPath: 'src/a.ts', runner: { run } };
}
const candidate = () => Buffer.from('export const value = 2;\n');
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('retained candidate handoff', () => {
  it('validates commit and hands the exact immutable snapshot to the independent runner', async () => {
    const options = fixture();
    const input = candidate();
    const snapshot = await verifyRetainedCandidate(options, input);
    input.fill(0);
    expect(options.runner.run).toHaveBeenCalledOnce();
    expect(options.runner.run.mock.calls[0][0]).toEqual({ snapshot, timeoutMs: 120_000 });
    expect(snapshot.files().map(f => [f.path, Buffer.from(f.content).toString()])).toEqual([
      ['src/a.ts', 'export const value = 2;\n'], ['test/a.test.ts', 'test();\n'],
    ]);
  });
  it('rejects incorrect digest, stale commit, unsafe diff and non-baseline base before runner', async () => {
    const options = fixture();
    await expect(verifyRetainedCandidate({ ...options, baseDigest: '0'.repeat(64) }, candidate())).rejects.toThrow();
    await expect(verifyRetainedCandidate({ ...options, baselineCommit: '0'.repeat(40) }, candidate())).rejects.toThrow();
    await expect(verifyRetainedCandidate(options, Buffer.from('// NOSONAR\n'))).rejects.toThrow();
    const altered = Snapshot.fromUntrustedFiles(options.base.files().map(f => f.path === 'src/a.ts' ? { ...f, content: candidate() } : f));
    await expect(verifyRetainedCandidate({ ...options, base: altered, baseDigest: altered.digest }, Buffer.from('export const value = 3;\n'))).rejects.toThrow();
    expect(options.runner.run).not.toHaveBeenCalled();
  });
  it('rejects unchanged and malformed candidate and unauthorized path before runner', async () => {
    const options = fixture();
    await expect(verifyRetainedCandidate(options, Buffer.from('export const value = 1;\n'))).rejects.toThrow();
    await expect(verifyRetainedCandidate(options, Buffer.from([0xff]))).rejects.toThrow();
    await expect(verifyRetainedCandidate({ ...options, authorizedPath: 'src/../test/a.test.ts' }, candidate())).rejects.toThrow();
    expect(options.runner.run).not.toHaveBeenCalled();
  });
  it.each([{ exitCode: 1, timedOut: false }, { exitCode: 0, timedOut: true }, { exitCode: null, timedOut: false }, undefined])('fails closed on runner result %j', async result => {
    const options = fixture(); options.runner.run.mockResolvedValue(result);
    await expect(verifyRetainedCandidate(options, candidate())).rejects.toThrow('Functional tests failed');
  });
  it('propagates runner failures without returning a snapshot', async () => {
    const options = fixture(); options.runner.run.mockRejectedValue(new Error('runner unavailable'));
    await expect(verifyRetainedCandidate(options, candidate())).rejects.toThrow('runner unavailable');
  });
});

describe.skipIf(process.platform !== 'linux' || typeof process.getuid !== 'function')('collector integration (no quiescence proof)', () => {
  it('collects one file and verifies it; leaves the root fd open', async () => {
    const options = fixture();
    const root = mkdtempSync(join(tmpdir(), 'retained-tree-')); dirs.push(root);
    mkdirSync(join(root, 'src')); writeFileSync(join(root, 'src/a.ts'), candidate());
    const rootFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const snapshot = await collectAndVerifyRetainedCandidate({ ...options, rootFd, expectedUid: process.getuid!() });
      expect(snapshot.digest).toBe(options.runner.run.mock.calls[0][0].snapshot.digest);
      expect(options.runner.run).toHaveBeenCalledOnce();
    } finally { closeSync(rootFd); }
  });
  it('does not call the runner when collection rejects a symlink', async () => {
    const options = fixture();
    const root = mkdtempSync(join(tmpdir(), 'retained-tree-')); dirs.push(root);
    mkdirSync(join(root, 'src')); symlinkSync('/etc/passwd', join(root, 'src/a.ts'));
    const rootFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await expect(collectAndVerifyRetainedCandidate({ ...options, rootFd, expectedUid: process.getuid!() })).rejects.toThrow('collection failed');
      expect(options.runner.run).not.toHaveBeenCalled();
    } finally { closeSync(rootFd); }
  });
});
