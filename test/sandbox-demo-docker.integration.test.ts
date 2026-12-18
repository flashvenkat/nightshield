import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { CandidateStore } from '../src/candidate-store.js';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { createOfflineRunner } from '../src/offline-runner.js';
import { runApprovedSandboxDemo } from '../src/sandbox-demo.js';
import { Snapshot } from '../src/snapshot.js';

const image = process.env.NIGHTSHIELD_TEST_DOCKER_IMAGE;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

// Real network-disabled Docker runner; Sonar, approval and repository are synthetic.
it.runIf(Boolean(image))('tests and recovers an approved deterministic synthetic repair in real offline Docker', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'nightshield-deterministic-docker-'));
  const repository = join(root, 'repo'), fence = join(root, 'fence');
  mkdirSync(repository); mkdirSync(join(repository, 'src')); mkdirSync(join(repository, 'test'));
  for (const name of ['fence', 'candidates', 'checkpoints']) mkdirSync(join(root, name), { mode: 0o700 });
  const original = "export function f(observe) {\n  if (observe()) { return 'same'; } else { return 'same'; }\n}\n";
  const packageJson = JSON.stringify({ name: 'deterministic-probe', version: '1.0.0', scripts: { test: 'node --test test/check.cjs' } });
  const lockfile = JSON.stringify({ name: 'deterministic-probe', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'deterministic-probe', version: '1.0.0' } } });
  const test = "const { test } = require('node:test');\nconst assert = require('node:assert/strict');\nconst { readFileSync } = require('node:fs');\ntest('behavior', () => { const code = readFileSync('src/a.ts','utf8').replace('export function','function'); const f = new Function(code + '; return f;')(); for (const value of [true,false]) { let calls=0; assert.equal(f(() => { calls++; return value; }), 'same'); assert.equal(calls,1); } });\n";
  const files = [{ path: 'src/a.ts', content: original }, { path: 'package.json', content: packageJson },
    { path: 'package-lock.json', content: lockfile }, { path: 'test/check.cjs', content: test }];
  try {
    for (const file of files) writeFileSync(join(repository, file.path), file.content);
    const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repository, encoding: 'utf8' }).trim();
    git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
    git('add', '.'); git('commit', '-qm', 'synthetic baseline');
    const baseCommit = git('rev-parse', 'HEAD');
    const base = Snapshot.fromUntrustedFiles(files.map(file => ({ path: file.path, executable: false, content: Buffer.from(file.content) })));
    const project = 'flashvenkat_nightshield-sandbox';
    const issue = { key: 'synthetic', rule: 'typescript:S3923', component: `${project}:src/a.ts`, project, line: 2, message: 'Synthetic issue' };
    const store = new CandidateStore(join(root, 'candidates'));
    const runner = createOfflineRunner({ image: image!, lockfile, expectedLockfileSha256: sha(lockfile), artifacts: [], fenceDirectory: fence });
    const result = await runApprovedSandboxDemo({ source: { search: async () => ({ content: [{ type: 'text', text: JSON.stringify({ issues: [issue], paging: { pageIndex: 1, pageSize: 100, total: 1 } }) }] }) },
      repository, baseCommit, analysisCommit: baseCommit, base, baseDigest: base.digest, issueKey: issue.key, authorizedPath: 'src/a.ts',
      operationKey: randomUUID(), checkpoints: new LocalCheckpointStore(join(root, 'checkpoints')), candidateStore: store,
      logPath: join(root, 'events.jsonl'), reportId: randomUUID(), runner, approve: async () => true });
    expect(result.providerMode).toBe('deterministic'); expect(result.workflow.status).toBe('succeeded');
    expect(result.report.candidate).toEqual(result.candidateRecord);
    const recovered = await store.load(result.candidateRecord!.operationId, result.candidateRecord!.digest);
    expect(recovered?.digest).toBe(result.candidate?.digest);
    expect(readFileSync(join(repository, 'src/a.ts'), 'utf8')).toBe(original); expect(git('status', '--porcelain')).toBe('');
  } finally {
    if (readdirSync(fence).length === 0) rmSync(root, { recursive: true, force: true });
    else console.error(`Docker fence retained for manual reconciliation: ${fence}`);
  }
}, 180_000);
