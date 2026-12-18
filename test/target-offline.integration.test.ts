import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createOfflineRunnerFromCache } from '../src/offline-runner.js';
import { Snapshot, type SnapshotFile } from '../src/snapshot.js';

const commit = '42b29609c5cee282eab7426d51364c953258d594';
const lockSha256 = '932ebd20d3e9d41dbfd15c2cdfb92057c56f3083aad41fe7417a8805dc8950c3';
const repository = process.env.NIGHTSHIELD_TARGET_REPOSITORY;
const cache = process.env.NIGHTSHIELD_TARGET_CACHE;
const image = process.env.NIGHTSHIELD_TEST_DOCKER_IMAGE;

describe('authorized sandbox baseline', () => {
  it.runIf(Boolean(repository && cache && image))('tests only the authorized Git tree with offline locked dependencies', async () => {
    const git = (args: string[]) => execFileSync('/usr/bin/git', args, {
      cwd: repository!, timeout: 10_000, maxBuffer: 2 * 1024 * 1024,
      env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
    });
    expect(git(['rev-parse', '--verify', 'HEAD^{commit}']).toString().trim()).toBe(commit);
    const entries = git(['ls-tree', '-r', '-z', '--full-tree', commit]).toString('utf8').split('\0').filter(Boolean);
    const files: SnapshotFile[] = entries.map(entry => {
      const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/s.exec(entry);
      if (!match) throw new Error('Unsupported baseline tree entry');
      const content = git(['cat-file', 'blob', match[2]]);
      const object = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
      if (object !== match[2]) throw new Error('Baseline blob integrity mismatch');
      return { path: match[3], executable: match[1] === '100755', content };
    });
    const snapshot = Snapshot.fromUntrustedFiles(files);
    const lockfile = snapshot.files().find(file => file.path === 'package-lock.json');
    if (!lockfile) throw new Error('Baseline lockfile missing');
    if (typeof process.getuid !== 'function') throw new Error('Unix owner identity required');
    // Stable and persistent across attempts: an ambiguous container blocks a retry.
    const parent = join(process.cwd(), '.omega');
    try { mkdirSync(parent, { mode: 0o700 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stat = lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) throw new Error('Private .omega directory required');
    const directory = join(parent, 'target-docker-fence');
    try { mkdirSync(directory, { mode: 0o700 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    try {
      const runner = createOfflineRunnerFromCache({ image: image!, lockfile: Buffer.from(lockfile.content).toString('utf8'),
        expectedLockfileSha256: lockSha256, cachePath: cache!, fenceDirectory: directory });
      await expect(runner.run({ snapshot, timeoutMs: 120_000 })).resolves.toEqual({ exitCode: 0, timedOut: false });
      expect(readdirSync(directory)).toEqual([]);
    } finally {
      if (readdirSync(directory).length !== 0) console.error(`Docker fence retained for reconciliation: ${directory}`);
    }
  }, 140_000);
});
