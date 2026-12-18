import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { runRepairOrchestration, type SecureEngineerLauncher } from '../src/repair-orchestrator.js';
import { createOfflineRunnerFromCache } from '../src/offline-runner.js';
import type { DockerTransport } from '../src/docker-test-runner.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture(withNpm = false) {
  const root = mkdtempSync(join(tmpdir(), 'nightshield-orchestration-'));
  dirs.push(root);
  const repository = join(root, 'repo');
  const worktreeParent = join(root, 'worktrees');
  const checkpoints = join(root, 'checkpoints');
  mkdirSync(repository); mkdirSync(worktreeParent); mkdirSync(checkpoints);
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repository, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
  mkdirSync(join(repository, 'src'));
  writeFileSync(join(repository, 'src/a.ts'), 'export const a = 1;\n');
  if (withNpm) {
    writeFileSync(join(repository, 'package.json'), '{"name":"fixture","version":"1.0.0"}');
    writeFileSync(join(repository, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{}}}');
  }
  git('add', '.'); git('commit', '-qm', 'baseline');
  const baseCommit = git('rev-parse', 'HEAD');
  const runner = { run: vi.fn().mockResolvedValue({ exitCode: 0, timedOut: false }) };
  const discover = vi.fn().mockResolvedValue([{ key: 'two', component: 'project:src/a.ts' }, { key: 'one', component: 'project:src/a.ts' }]);
  const options = { projectKey: 'project', baseCommit, operationKey: 'operation', repository, worktreeParent,
    currentCommit: async () => git('rev-parse', 'HEAD'), discover, checkpoints: new LocalCheckpointStore(checkpoints), runner };
  const launcher: SecureEngineerLauncher = { launch: vi.fn(async ({ worktree }) => { writeFileSync(join(worktree, 'src/a.ts'), 'export const a = 2;\n'); }) };
  return { options, runner, launcher };
}

describe('repair orchestration', () => {
  it('connects Omega grouped IDs, isolated worktree and captured snapshot to the runner', async () => {
    const { options, launcher, runner } = fixture();
    const result = await runRepairOrchestration({ ...options, launcher });
    expect(result.workflow.status, JSON.stringify(result.workflow)).toBe('succeeded');
    expect(launcher.launch).toHaveBeenCalledOnce();
    expect(result.retained).toHaveLength(1);
    expect(result.retained[0]).toMatchObject({ verified: true, task: { issueKeys: ['one', 'two'] } });
    expect(readFileSync(join(result.retained[0].worktree, 'src/a.ts'), 'utf8')).toContain('= 2');
    expect(readFileSync(join(options.repository, 'src/a.ts'), 'utf8')).toContain('= 1');
    expect(runner.run).toHaveBeenCalledOnce();
    const request = runner.run.mock.calls[0][0];
    expect(request.snapshot.files().map((f: { path: string }) => f.path)).toEqual(['src/a.ts']);
    expect(Buffer.from(request.snapshot.files()[0].content).toString()).toContain('= 2');
    const repeat = await runRepairOrchestration({ ...options, launcher });
    expect(repeat.workflow.status).not.toBe('succeeded');
    expect(launcher.launch).toHaveBeenCalledOnce();
  });
  it('wires a baseline-pinned offline runner through the Omega verification handoff', async () => {
    const { options, launcher } = fixture(true);
    const lockfile = readFileSync(join(options.repository, 'package-lock.json'), 'utf8');
    const fenceDirectory = mkdtempSync(join(tmpdir(), 'nightshield-runner-fence-'));
    dirs.push(fenceDirectory);
    const id = 'b'.repeat(64);
    const invoke = vi.fn<DockerTransport['invoke']>(async args => ({ exitCode: 0, stdout: args[0] === 'image' ? 'null' : id }));
    const runner = createOfflineRunnerFromCache({ image: `sha256:${'a'.repeat(64)}`, lockfile,
      expectedLockfileSha256: createHash('sha256').update(lockfile).digest('hex'), cachePath: fenceDirectory,
      fenceDirectory, transport: { invoke } });
    const result = await runRepairOrchestration({ ...options, launcher, runner });
    expect(result.workflow.status).toBe('succeeded');
    expect(result.retained[0].verified).toBe(true);
    expect(invoke.mock.calls.map(([args]) => args[0])).toEqual(['image', 'create', 'start', 'rm']);
  });
  it('fails closed without the secure launcher and removes the clean worktree', async () => {
    const { options, runner } = fixture();
    const result = await runRepairOrchestration(options);
    expect(result.workflow.status).not.toBe('succeeded');
    expect(result.retained).toEqual([]);
    expect(runner.run).not.toHaveBeenCalled();
  });
  it('retains dirty work when the launcher fails and never tests it', async () => {
    const { options, runner } = fixture();
    const launcher: SecureEngineerLauncher = { launch: async ({ worktree }) => { writeFileSync(join(worktree, 'src/a.ts'), 'partial'); throw new Error('ambiguous'); } };
    const result = await runRepairOrchestration({ ...options, launcher });
    expect(result.workflow.status).not.toBe('succeeded');
    expect(result.retained).toMatchObject([{ verified: false }]);
    expect(runner.run).not.toHaveBeenCalled();
  });
  it('rejects unauthorized diffs before running tests', async () => {
    const { options, runner } = fixture();
    const launcher: SecureEngineerLauncher = { launch: async ({ worktree }) => { writeFileSync(join(worktree, 'other'), 'bad'); } };
    const result = await runRepairOrchestration({ ...options, launcher });
    expect(result.workflow.status).not.toBe('succeeded');
    expect(result.retained).toMatchObject([{ verified: false }]);
    expect(runner.run).not.toHaveBeenCalled();
  });
  it('retains candidate when tests fail or the baseline becomes stale during testing', async () => {
    for (const stale of [false, true]) {
      const { options, launcher, runner } = fixture();
      if (stale) runner.run.mockImplementation(async () => {
        writeFileSync(join(options.repository, 'src/a.ts'), 'export const a = 3;\n');
        execFileSync('/usr/bin/git', ['commit', '-am', 'new baseline', '-q'], { cwd: options.repository });
        return { exitCode: 0, timedOut: false };
      });
      else runner.run.mockResolvedValue({ exitCode: 1, timedOut: false });
      const result = await runRepairOrchestration({ ...options, launcher });
      expect(result.workflow.status).not.toBe('succeeded');
      expect(result.retained).toMatchObject([{ verified: false }]);
    }
  });
});
