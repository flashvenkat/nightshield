import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { CandidateStore } from '../src/candidate-store.js';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { createOfflineRunnerFromCache } from '../src/offline-runner.js';
import { runApprovedSandboxDemo } from '../src/sandbox-demo.js';
import { Snapshot, type SnapshotFile } from '../src/snapshot.js';

const enabled = process.env.NIGHTSHIELD_REAL_CANDIDATE === '1';
const repository = process.env.NIGHTSHIELD_SANDBOX_DIR ?? resolve('..', 'nightshield-sandbox');
const commit = '42b29609c5cee282eab7426d51364c953258d594';
const lockDigest = '932ebd20d3e9d41dbfd15c2cdfb92057c56f3083aad41fe7417a8805dc8950c3';
const project = 'flashvenkat_nightshield-sandbox';
const issueKey = 'AaKBoIkuqL_06fsmpIpe';
const image = 'sha256:d3f9b422a9bdb6b3fd243ea1965f668f136163d2df6c37ae2821302825c94e41';
// Normalized observations from the read-only MCP issue query of main in this session.
// This recorded envelope is NOT a future live query or analysis-revision attestation.
const findings = [
  { key: 'AaKBoIkuqL_06fsmpIpd', rule: 'typescript:S3516', project, component: `${project}:src/status.ts`, severity: 'BLOCKER', status: 'OPEN', message: 'Refactor this function to not always return the same value.', textRange: { startLine: 2, endLine: 2 } },
  { key: issueKey, rule: 'typescript:S3923', project, component: `${project}:src/status.ts`, severity: 'MAJOR', status: 'OPEN', message: "Remove this conditional structure or edit its code blocks so that they're not all the same.", textRange: { startLine: 3, endLine: 7 } },
];

// Explicit opt-in: creates only private NightShield artifacts and network-none Docker
// test containers. It never writes a candidate to the sandbox or contacts Sonar.
it.runIf(enabled)('processes recorded real sandbox findings into a deterministic offline-tested candidate', async () => {
  const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repository, encoding: 'buffer', timeout: 10_000, maxBuffer: 2 * 1024 * 1024, env });
  expect(git('rev-parse', '--verify', 'HEAD^{commit}').toString().trim()).toBe(commit);
  expect(git('status', '--porcelain').toString()).toBe('');
  const entries = git('ls-tree', '-r', '-z', '--full-tree', commit).toString('utf8').split('\0').filter(Boolean);
  const files: SnapshotFile[] = entries.map(entry => {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/s.exec(entry);
    if (!match) throw new Error('Unsupported baseline tree');
    const content = git('cat-file', 'blob', match[2]);
    if (createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex') !== match[2]) throw new Error('Blob integrity mismatch');
    return { path: match[3], executable: match[1] === '100755', content };
  });
  const base = Snapshot.fromUntrustedFiles(files);
  const lockfile = Buffer.from(base.files().find(file => file.path === 'package-lock.json')!.content).toString('utf8');
  expect(createHash('sha256').update(lockfile).digest('hex')).toBe(lockDigest);
  const parent = join(process.cwd(), '.omega');
  const stat = lstatSync(parent);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid!() || (stat.mode & 0o7777) !== 0o700) throw new Error('Private output root required');
  const directory = join(parent, `sandbox-candidate-${randomUUID()}`);
  mkdirSync(directory, { mode: 0o700 });
  for (const name of ['checkpoints', 'candidates', 'fence']) mkdirSync(join(directory, name), { mode: 0o700 });
  const store = new CandidateStore(join(directory, 'candidates'));
  const runner = createOfflineRunnerFromCache({ image, lockfile, expectedLockfileSha256: lockDigest, cachePath: join(process.env.HOME ?? '/tmp', '.npm'), fenceDirectory: join(directory, 'fence') });
  const input = { issues: findings, paging: { pageIndex: 1, pageSize: 100, total: findings.length } };
  writeFileSync(join(directory, 'findings.json'), JSON.stringify({ provenance: 'normalized MCP main-branch issue response captured in this session; not a fresh query', historicalAnalysisId: 'd0beed1b-05fc-4027-b201-8ef614cff45b', historicalAnalysisRevision: commit, ...input }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  try {
    const result = await runApprovedSandboxDemo({ source: { search: async (key, page) => {
      if (key !== project || page !== 1) throw new Error('Unexpected issue request');
      return { content: [{ type: 'text', text: JSON.stringify(input) }] };
    } }, repository, baseCommit: commit, analysisCommit: commit, base, baseDigest: base.digest, issueKey,
      authorizedPath: 'src/status.ts', operationKey: randomUUID(), checkpoints: new LocalCheckpointStore(join(directory, 'checkpoints')),
      candidateStore: store, logPath: join(directory, 'events.jsonl'), reportId: randomUUID(), runner,
      // The owner authorized a disposable candidate and independent tests, not application.
      approve: async plan => plan.issueKey === issueKey && plan.baseCommit === commit && plan.line === 3 });
    expect(result.workflow.status, JSON.stringify(result.report)).toBe('succeeded');
    expect(result.providerMode).toBe('deterministic');
    expect(result.candidateRecord).toBeDefined();
    const recovered = await store.load(result.candidateRecord!.operationId, result.candidateRecord!.digest);
    expect(recovered?.digest).toBe(result.candidate!.digest);
    expect(git('rev-parse', 'HEAD').toString().trim()).toBe(commit);
    expect(git('status', '--porcelain').toString()).toBe('');
    expect(readdirSync(join(directory, 'fence'))).toEqual([]);
    writeFileSync(join(directory, 'morning-report.json'), JSON.stringify({ plan: result.plan, report: result.report, providerMode: result.providerMode,
      provenance: 'current MCP issue observation replayed through Sentinel; revision based on previously recorded analysis, not re-queried', sourceRepositoryChanged: false,
      sonarReanalysisPerformed: false, liveApplicationAuthorized: false }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    expect(readFileSync(join(directory, 'morning-report.json'), 'utf8')).toContain('deterministic');
    console.log(`NightShield candidate artifacts: ${directory}`);
  } catch (error) {
    console.error(`NightShield artifacts retained for reconciliation: ${directory}`);
    throw error;
  }
}, 180_000);
