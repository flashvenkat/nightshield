import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('survives real SIGKILL after sentinel stage and resumes in a fresh process without repeating discovery', { timeout: 20_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'ns-real-crash-'));
  dirs.push(root);
  const repo = join(root, 'repo');
  const worktreeParent = join(root, 'worktrees');
  const checkpointsDir = join(root, 'checkpoints');
  const logPath = join(root, 'events.jsonl');
  const markerPath = join(root, 'discover-calls.txt');
  const resumeJsonPath = join(root, 'resume.json');

  for (const dir of [repo, worktreeParent, checkpointsDir]) mkdirSync(dir, { mode: 0o700 });
  mkdirSync(join(repo, 'src'), { mode: 0o700 });
  writeFileSync(join(repo, 'src', 'status.ts'), 'export function ok() { return true; }\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  const viteNode = resolve('node_modules/vite-node/vite-node.mjs');
  const childScript = resolve('test/fixtures/collab-crash-child.mjs');
  const commonArgs = [repo, worktreeParent, checkpointsDir, logPath, markerPath, commit, resumeJsonPath];

  // 1. Start process 1, wait for sentinel_done IPC, then SIGKILL it.
  const first = spawn(process.execPath, [viteNode, childScript, 'crash-after-sentinel', ...commonArgs], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    const t = setTimeout(() => rejectReady(new Error('Timed out waiting for sentinel_done')), 15_000);
    first.on('message', msg => {
      if (msg === 'sentinel_done') {
        clearTimeout(t);
        resolveReady();
      }
    });
    first.once('exit', code => {
      clearTimeout(t);
      rejectReady(new Error(`First process exited early with code ${code}`));
    });
  });

  first.kill('SIGKILL');
  await new Promise(resolveExit => first.once('exit', resolveExit));

  // Verify discovery executed exactly once before SIGKILL.
  expect(readFileSync(markerPath, 'utf8').trim().split('\n')).toEqual(['DISCOVERED']);

  // 2. Start fresh process 2 with --resume from the durable checkpoint.
  const second = spawn(process.execPath, [viteNode, childScript, 'resume', ...commonArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  second.stdout.on('data', c => { stdout += c; });
  const exitCode = await new Promise<number | null>(resolveExit => second.once('close', resolveExit));

  expect(exitCode).toBe(0);
  expect(stdout).toContain('RESUME_STATUS: succeeded');
  // Discovery MUST NOT have been repeated in process 2!
  expect(readFileSync(markerPath, 'utf8').trim().split('\n')).toEqual(['DISCOVERED']);
});
