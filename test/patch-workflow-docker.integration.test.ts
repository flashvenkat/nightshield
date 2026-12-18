import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { createOfflineRunner } from '../src/offline-runner.js';
import { runPatchWorkflow } from '../src/patch-workflow.js';
import { Snapshot } from '../src/snapshot.js';
import { Sentinel } from '../src/sentinel.js';

const image = process.env.NIGHTSHIELD_TEST_DOCKER_IMAGE;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

// Opt-in synthetic fixture: real Docker test execution, simulated discovery/provider.
// The caller must independently trust the local image and private Docker daemon.
it.runIf(Boolean(image))('runs a simulated patch through Omega and the real offline Docker test runner', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'nightshield-patch-docker-'));
  const repository = join(root, 'repo'), fence = join(root, 'fence');
  mkdirSync(repository); mkdirSync(join(repository, 'src')); mkdirSync(join(repository, 'test'));
  mkdirSync(fence, { mode: 0o700 }); mkdirSync(join(root, 'checkpoints'), { mode: 0o700 });
  const original = 'export const value = 1;\n', replacement = 'export const value = 2;\n';
  const packageJson = JSON.stringify({ name: 'offline-patch-probe', version: '1.0.0', scripts: { test: 'node --test test/check.cjs' } });
  const lockfile = JSON.stringify({ name: 'offline-patch-probe', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'offline-patch-probe', version: '1.0.0' } } });
  const test = "const { test } = require('node:test');\nconst { strictEqual } = require('node:assert');\nconst { readFileSync } = require('node:fs');\ntest('repair', () => strictEqual(readFileSync('src/a.ts', 'utf8'), 'export const value = 2;\\n'));\n";
  const files = [
    { path: 'src/a.ts', content: original }, { path: 'package.json', content: packageJson },
    { path: 'package-lock.json', content: lockfile }, { path: 'test/check.cjs', content: test },
  ];
  try {
    for (const file of files) writeFileSync(join(repository, file.path), file.content);
    const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repository, encoding: 'utf8' }).trim();
    git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
    git('add', '.'); git('commit', '-qm', 'synthetic baseline');
    const baseCommit = git('rev-parse', 'HEAD');
    const base = Snapshot.fromUntrustedFiles(files.map(file => ({ path: file.path, executable: false, content: Buffer.from(file.content) })));
    const runner = createOfflineRunner({ image: image!, lockfile, expectedLockfileSha256: sha(lockfile), artifacts: [], fenceDirectory: fence });
    const baseline = await runner.run({ snapshot: base, timeoutMs: 120_000 });
    expect(baseline.timedOut).toBe(false);
    expect(baseline.exitCode).not.toBe(0);
    const issue = { key: 'synthetic', rule: 'typescript:S3923', component: 'fixture:src/a.ts', project: 'fixture', message: 'Synthetic issue' };
    const sentinel = new Sentinel({ search: async () => ({ content: [{ type: 'text', text: JSON.stringify({ issues: [issue], paging: { pageIndex: 1, pageSize: 100, total: 1 } }) }] }) }, 'fixture');
    const result = await runPatchWorkflow({ repository, projectKey: 'fixture', baseCommit, base, baseDigest: base.digest,
      authorizedPath: 'src/a.ts', operationKey: randomUUID(), checkpoints: new LocalCheckpointStore(join(root, 'checkpoints')),
      logPath: join(root, 'report.jsonl'), reportId: randomUUID(), discover: () => sentinel.discover(),
      provider: { kind: 'simulation', propose: async () => ({ path: 'src/a.ts', originalSha256: sha(original), replacement }) }, runner });
    expect(result.workflow.status).toBe('succeeded');
    expect(result.report.status).toBe('completed');
    expect(Buffer.from(result.candidate!.files().find(file => file.path === 'src/a.ts')!.content).toString()).toBe(replacement);
    expect(readFileSync(join(repository, 'src/a.ts'), 'utf8')).toBe(original);
    expect(git('status', '--porcelain')).toBe('');
  } finally {
    if (readdirSync(fence).length === 0) rmSync(root, { recursive: true, force: true });
    else console.error(`Docker fence retained for manual reconciliation: ${fence}`);
  }
}, 300_000);
