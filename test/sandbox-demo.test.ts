import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CandidateStore } from '../src/candidate-store.js';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { createOfflineRunner } from '../src/offline-runner.js';
import { runApprovedSandboxDemo, runBracketedSandboxDemo } from '../src/sandbox-demo.js';
import { SandboxAnalysisReader } from '../src/sandbox-analysis-reader.js';
import { Snapshot } from '../src/snapshot.js';
import type { DockerTransport } from '../src/docker-test-runner.js';

const roots: string[] = [];
const project = 'flashvenkat_nightshield-sandbox';
const source = "export function f(x: boolean) {\n  if (x) { return 'same'; } else { return 'same'; }\n}\n";
const lock = JSON.stringify({ lockfileVersion: 3, packages: { '': {} } });
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sandbox-demo-')); roots.push(root);
  const repository = join(root, 'repo'); mkdirSync(repository); mkdirSync(join(repository, 'src'));
  for (const dir of ['checkpoints', 'candidates', 'fence']) mkdirSync(join(root, dir), { mode: 0o700 });
  writeFileSync(join(repository, 'src/a.ts'), source); writeFileSync(join(repository, 'package-lock.json'), lock);
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repository, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
  git('add', '.'); git('commit', '-qm', 'synthetic baseline');
  const baseCommit = git('rev-parse', 'HEAD');
  const base = Snapshot.fromUntrustedFiles([{ path: 'src/a.ts', executable: false, content: Buffer.from(source) }, { path: 'package-lock.json', executable: false, content: Buffer.from(lock) }]);
  const issue = { key: 'synthetic', project, component: `${project}:src/a.ts`, rule: 'typescript:S3923', line: 2, message: 'untrusted data' };
  const search = vi.fn(async () => ({ content: [{ type: 'text', text: JSON.stringify({ issues: [issue], paging: { pageIndex: 1, pageSize: 100, total: 1 } }) }] }));
  const invoke = vi.fn<DockerTransport['invoke']>(async args => ({ exitCode: 0, stdout: args[0] === 'image' ? 'null' : 'b'.repeat(64) }));
  const store = new CandidateStore(join(root, 'candidates'));
  const runner = createOfflineRunner({ image: `sha256:${'a'.repeat(64)}`, lockfile: lock, expectedLockfileSha256: sha(lock), artifacts: [], fenceDirectory: join(root, 'fence'), transport: { invoke } });
  const approve = vi.fn(async () => true);
  return { root, repository, baseCommit, base, issue, search, invoke, store, approve, git, options: {
    source: { search }, repository, baseCommit, analysisCommit: baseCommit, base, baseDigest: base.digest,
    issueKey: issue.key, authorizedPath: 'src/a.ts', operationKey: 'fixture', checkpoints: new LocalCheckpointStore(join(root, 'checkpoints')),
    candidateStore: store, logPath: join(root, 'events.jsonl'), reportId: 'fixture', runner, approve,
  } };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('runs approved synthetic Sonar discovery through deterministic Omega, offline runner and durable recovery', async () => {
  const f = fixture(); const result = await runApprovedSandboxDemo(f.options);
  expect(f.search).toHaveBeenCalledOnce(); expect(f.approve).toHaveBeenCalledWith(result.plan);
  expect(result.providerMode).toBe('deterministic'); expect(result.workflow.status).toBe('succeeded');
  expect(result.report).toMatchObject({ status: 'completed', repairKind: 'deterministic', tasks: { started: 1, verified: 1, failed: 0 }, candidate: result.candidateRecord });
  expect(f.invoke.mock.calls.map(([args]) => args[0])).toEqual(['image', 'create', 'start', 'rm']);
  const recovered = await f.store.load(result.candidateRecord!.operationId, result.candidateRecord!.digest);
  expect(recovered?.digest).toBe(result.candidate?.digest);
  expect(Buffer.from(recovered!.files().find(file => file.path === 'src/a.ts')!.content).toString()).toContain("void (x); return 'same';");
  expect(readFileSync(join(f.repository, 'src/a.ts'), 'utf8')).toBe(source); expect(f.git('status', '--porcelain')).toBe('');
  expect(readFileSync(join(f.root, 'events.jsonl'), 'utf8')).not.toContain('untrusted data');
});

it('brackets synthetic issue discovery with the same baseline analysis before approval', async () => {
  const f = fixture();
  const read = vi.fn(async () => ({ paging: { pageIndex: 1, pageSize: 5, total: 1 }, analyses: [{ key: 'synthetic-analysis', date: '2026-01-01T00:00:00Z', revision: f.baseCommit }] }));
  const { analysisCommit: _ignored, ...options } = f.options;
  const result = await runBracketedSandboxDemo({ ...options, analysisReader: { read } });
  expect(result.workflow.status).toBe('succeeded');
  expect(read.mock.calls).toEqual([[project, 'main'], [project, 'main']]);
  expect(read.mock.invocationCallOrder[0]).toBeLessThan(f.search.mock.invocationCallOrder[0]);
  expect(f.search.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[1]);
  expect(read.mock.invocationCallOrder[1]).toBeLessThan(f.approve.mock.invocationCallOrder[0]);
});

it('composes the pinned public-history adapter with bracketed synthetic discovery', async () => {
  const f = fixture();
  const fetcher = vi.fn(async () => {
    const response = new Response(JSON.stringify({ paging: { pageIndex: 1, pageSize: 100, total: 1 }, analyses: [{ key: 'synthetic-analysis', date: '2026-01-01T00:00:00Z', revision: f.baseCommit }] }), { headers: { 'content-type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: 'https://sonarcloud.io/api/project_analyses/search?project=flashvenkat_nightshield-sandbox&branch=main&ps=100' });
    return response;
  });
  const { analysisCommit: _ignored, ...options } = f.options;
  const result = await runBracketedSandboxDemo({ ...options, analysisReader: new SandboxAnalysisReader({ fetch: fetcher as typeof fetch }) });
  expect(result.workflow.status).toBe('succeeded');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(f.approve).toHaveBeenCalledOnce();
});

it('does not fall back to unbracketed discovery when the required reader is missing', async () => {
  const f = fixture();
  const { analysisCommit: _ignored, ...options } = f.options;
  await expect(runBracketedSandboxDemo({ ...options, analysisReader: undefined as never })).rejects.toThrow('Trusted analysis reader required');
  expect(f.search).not.toHaveBeenCalled();
  expect(f.approve).not.toHaveBeenCalled();
  expect(f.invoke).not.toHaveBeenCalled();
});

it('rejects a mismatched initial analysis before issue discovery', async () => {
  const f = fixture();
  const read = vi.fn(async () => ({ paging: { pageIndex: 1, pageSize: 5, total: 1 }, analyses: [{ key: 'synthetic-analysis', date: '2026-01-01T00:00:00Z', revision: '0'.repeat(40) }] }));
  const { analysisCommit: _ignored, ...options } = f.options;
  await expect(runBracketedSandboxDemo({ ...options, analysisReader: { read } })).rejects.toThrow('provenance check failed');
  expect(f.search).not.toHaveBeenCalled();
  expect(f.approve).not.toHaveBeenCalled();
  expect(f.invoke).not.toHaveBeenCalled();
});

it('does not approve or run a candidate when synthetic analysis changes during discovery', async () => {
  const f = fixture();
  const page = (key: string, revision: string) => ({ paging: { pageIndex: 1, pageSize: 5, total: 1 }, analyses: [{ key, date: '2026-01-01T00:00:00Z', revision }] });
  const read = vi.fn().mockResolvedValueOnce(page('first', f.baseCommit)).mockResolvedValueOnce(page('second', f.baseCommit));
  const { analysisCommit: _ignored, ...options } = f.options;
  await expect(runBracketedSandboxDemo({ ...options, analysisReader: { read } })).rejects.toThrow('provenance check failed');
  expect(f.approve).not.toHaveBeenCalled();
  expect(f.invoke).not.toHaveBeenCalled();
});

it('requires approval before the repair and does not call the runner if refused', async () => {
  const f = fixture(); f.approve.mockResolvedValue(false);
  await expect(runApprovedSandboxDemo(f.options)).rejects.toThrow('approval required');
  expect(f.invoke).not.toHaveBeenCalled();
});

it('rejects an unproven revision and unsupported finding before approval or execution', async () => {
  const f = fixture();
  await expect(runApprovedSandboxDemo({ ...f.options, analysisCommit: '0'.repeat(40) })).rejects.toThrow('revision');
  await expect(runApprovedSandboxDemo({ ...f.options, issueKey: 'not-found' })).rejects.toThrow('finding');
  expect(f.approve).not.toHaveBeenCalled(); expect(f.invoke).not.toHaveBeenCalled();
});
