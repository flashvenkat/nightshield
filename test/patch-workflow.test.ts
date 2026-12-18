import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { CandidateStore } from '../src/candidate-store.js';
import { prepareDockerInput, type DockerTransport } from '../src/docker-test-runner.js';
import { createOfflineRunner } from '../src/offline-runner.js';
import { runPatchWorkflow, type SimulatedPatchProvider } from '../src/patch-workflow.js';
import { Snapshot } from '../src/snapshot.js';
import { Sentinel } from '../src/sentinel.js';

const roots: string[] = [];
const original = 'export const value = 1;\n';
const replacement = 'export const value = 2;\n';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const lockfile = JSON.stringify({ lockfileVersion: 3, packages: { '': {} } });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'patch-workflow-')); roots.push(root);
  const repository = join(root, 'repo'); mkdirSync(repository); mkdirSync(join(repository, 'src'));
  mkdirSync(join(root, 'checkpoints')); mkdirSync(join(root, 'fence'), { mode: 0o700 });
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repository, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
  writeFileSync(join(repository, 'src/a.ts'), original); writeFileSync(join(repository, 'package-lock.json'), lockfile);
  git('add', '.'); git('commit', '-qm', 'base');
  const baseCommit = git('rev-parse', 'HEAD');
  const base = Snapshot.fromUntrustedFiles([
    { path: 'src/a.ts', executable: false, content: Buffer.from(original) },
    { path: 'package-lock.json', executable: false, content: Buffer.from(lockfile) },
  ]);
  const propose = vi.fn(async () => ({ path: 'src/a.ts', originalSha256: sha(original), replacement }));
  const provider: SimulatedPatchProvider = { kind: 'simulation', propose };
  const run = vi.fn(async (_request: { snapshot: Snapshot; timeoutMs: number }) => ({ exitCode: 0 as number | null, timedOut: false }));
  return { root, git, propose, run, options: {
    repository, projectKey: 'fixture', baseCommit, base, baseDigest: base.digest, authorizedPath: 'src/a.ts',
    operationKey: randomUUID(), checkpoints: new LocalCheckpointStore(join(root, 'checkpoints')),
    logPath: join(root, 'report.jsonl'), reportId: randomUUID(),
    discover: async () => [{ key: 'one', rule: 'typescript:S3923', message: 'Synthetic issue', component: 'fixture:src/a.ts' }], provider, runner: { run },
  } };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('patch-only simulated workflow', () => {
  it('reports and checkpoints a verified candidate without changing source', async () => {
    const f = fixture(); const result = await runPatchWorkflow(f.options);
    expect(result.workflow.status).toBe('succeeded');
    expect(result.report.status).toBe('completed');
    expect(result.providerMode).toBe('simulation');
    expect(result.candidate).toBeDefined();
    expect(f.run).toHaveBeenCalledWith({ snapshot: result.candidate, timeoutMs: 120_000 });
    expect(Buffer.from(result.candidate!.files().find(file => file.path === 'src/a.ts')!.content)).toEqual(Buffer.from(replacement));
    expect(readFileSync(join(f.options.repository, 'src/a.ts'), 'utf8')).toBe(original);
    expect(f.git('status', '--porcelain')).toBe('');
    expect((await f.options.checkpoints.list()).length).toBeGreaterThan(0);
  });
  it('durably stores the tested candidate for explicitly authorized recovery', async () => {
    const f = fixture();
    const directory = join(f.root, 'candidates'); mkdirSync(directory, { mode: 0o700 });
    const store = new CandidateStore(directory);
    const result = await runPatchWorkflow({ ...f.options, candidateStore: store });
    expect(result.workflow.status).toBe('succeeded');
    expect(result.candidateRecord).toBeDefined();
    const recovered = await new CandidateStore(directory).load(result.candidateRecord!.operationId, result.candidateRecord!.digest);
    expect(recovered?.files()).toEqual(result.candidate?.files());
    await expect(store.load(result.candidateRecord!.operationId, '0'.repeat(64))).rejects.toThrow();
  });
  it('withholds the candidate when durable publication fails', async () => {
    const f = fixture();
    const store = new CandidateStore(join(f.root, 'missing'));
    const result = await runPatchWorkflow({ ...f.options, candidateStore: store });
    expect(result.workflow.status).not.toBe('succeeded');
    expect(result.candidate).toBeUndefined();
    expect(result.report.status).toBe('reconciliation_required');
  });
  it('binds the exact candidate archive to createOfflineRunner with mocked Docker, not real container execution', async () => {
    const f = fixture();
    const invoke = vi.fn<DockerTransport['invoke']>(async args => ({ exitCode: 0, stdout: args[0] === 'image' ? 'null' : 'b'.repeat(64) }));
    const runner = createOfflineRunner({ image: `sha256:${'a'.repeat(64)}`, lockfile, expectedLockfileSha256: sha(lockfile), artifacts: [], fenceDirectory: join(f.root, 'fence'), transport: { invoke } });
    const issue = { key: 'synthetic', rule: 'typescript:S3923', component: 'fixture:src/a.ts', project: 'fixture', message: 'Synthetic issue', line: 1, status: 'OPEN' };
    const search = vi.fn(async (_project: string, pageIndex: number) => ({ content: [{ type: 'text', text: JSON.stringify({ issues: pageIndex === 1 ? Array.from({ length: 100 }, (_, i) => ({ ...issue, key: `synthetic-${i}` })) : [issue], paging: { pageIndex, pageSize: 100, total: 101 } }) }] }));
    const sentinel = new Sentinel({ search }, 'fixture');
    const result = await runPatchWorkflow({ ...f.options, runner, discover: () => sentinel.discover() });
    expect(search).toHaveBeenCalledWith('fixture', 1);
    expect(search).toHaveBeenCalledWith('fixture', 2);
    expect(search).toHaveBeenCalledTimes(2);
    expect(result.workflow.status).toBe('succeeded');
    expect(result.candidate).toBeDefined();
    expect(invoke.mock.calls.map(([args]) => args[0])).toEqual(['image', 'create', 'start', 'rm']);
    const input = invoke.mock.calls[2][1]?.input;
    const expected = prepareDockerInput({ snapshot: result.candidate!, expectedSnapshotDigest: result.candidate!.digest, expectedLockfileSha256: sha(lockfile), artifacts: [] }).archive();
    expect(input).toEqual(expected);
    expect(input!.includes(Buffer.from(replacement))).toBe(true);
    expect(input!.includes(Buffer.from(original))).toBe(false);
  });
  it.each([{ exitCode: 1, timedOut: false }, { exitCode: 0, timedOut: true }, { exitCode: null, timedOut: false }])('fails closed on runner outcome %j', async outcome => {
    const f = fixture(); f.run.mockResolvedValue(outcome);
    const result = await runPatchWorkflow(f.options);
    expect(result.workflow.status).not.toBe('succeeded'); expect(result.candidate).toBeUndefined();
    expect(result.report.status).toBe('reconciliation_required');
  });
  it('rejects unauthorized patch before running tests', async () => {
    const f = fixture(); f.propose.mockResolvedValue({ path: 'src/other.ts', originalSha256: sha(original), replacement });
    const result = await runPatchWorkflow(f.options);
    expect(result.workflow.status).not.toBe('succeeded'); expect(result.candidate).toBeUndefined(); expect(f.run).not.toHaveBeenCalled();
  });
  it('rejects unauthorized discovery before invoking provider', async () => {
    const f = fixture();
    const result = await runPatchWorkflow({ ...f.options, discover: async () => [{ key: 'one', rule: 'typescript:S3923', message: 'Synthetic issue', component: 'fixture:src/other.ts' }] });
    expect(result.workflow.status).not.toBe('succeeded'); expect(f.propose).not.toHaveBeenCalled();
  });
  it('rejects a wrong digest or base differing from the commit', async () => {
    const f = fixture();
    await expect(runPatchWorkflow({ ...f.options, baseDigest: '0'.repeat(64) })).rejects.toThrow();
    const changed = Snapshot.fromUntrustedFiles(f.options.base.files().map(file => file.path === 'src/a.ts' ? { ...file, content: Buffer.from(replacement) } : file));
    await expect(runPatchWorkflow({ ...f.options, base: changed, baseDigest: changed.digest })).rejects.toThrow();
    expect(f.propose).not.toHaveBeenCalled();
  });
  it('detects a stale HEAD before provider and a change during tests', async () => {
    const f = fixture(); f.git('commit', '--allow-empty', '-qm', 'new');
    const stale = await runPatchWorkflow(f.options);
    expect(stale.workflow.status).not.toBe('succeeded'); expect(f.propose).not.toHaveBeenCalled();
    const g = fixture();
    g.run.mockImplementation(async () => { g.git('commit', '--allow-empty', '-qm', 'new'); return { exitCode: 0, timedOut: false }; });
    const changed = await runPatchWorkflow(g.options);
    expect(changed.workflow.status).not.toBe('succeeded'); expect(changed.candidate).toBeUndefined();
  });
});
