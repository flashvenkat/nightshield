import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { FreeLLMAPIAdapter } from '../src/freellmapi-adapter.js';
import { createIsolatedTirionLauncher } from '../src/isolated-tirion-launcher.js';
import { LocalOllamaRelay } from '../src/local-ollama-relay.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createRepo(): { worktree: string; commit: string } {
  const root = mkdtempSync(join(tmpdir(), 'ns-launcher-'));
  dirs.push(root);
  mkdirSync(join(root, 'src'), { mode: 0o700 });
  writeFileSync(join(root, 'src', 'status.ts'), 'export function status() { return "old"; }\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  return { worktree: root, commit };
}

it('fails closed when authorizedForLiveInference is not true', () => {
  const fenceDir = mkdtempSync(join(tmpdir(), 'ns-fence-'));
  dirs.push(fenceDir);
  const adapter = new FreeLLMAPIAdapter(fenceDir, 5);
  expect(() => createIsolatedTirionLauncher({
    authorizedForLiveInference: false,
    adapter,
  })).toThrow('Live Tirion inference is not authorized');
});

it('constructs isolated systemd+bwrap argv without host credentials and validates Tirion result + diff', async () => {
  const fenceDir = mkdtempSync(join(tmpdir(), 'ns-fence-'));
  dirs.push(fenceDir);
  const adapter = new FreeLLMAPIAdapter(fenceDir, 5, {
    env: { FREELLMAPI_API_KEY: 'super-secret-do-not-leak' },
  });
  const { worktree, commit } = createRepo();
  let capturedArgv: readonly string[] = [];

  const launcher = createIsolatedTirionLauncher({
    authorizedForLiveInference: true,
    adapter,
    tirionBinary: '/usr/local/bin/tirion',
    nodeBinary: '/usr/local/bin/node',
    timeoutSeconds: 60,
    maxModelRequests: 4,
    transport: async ({ argv }) => {
      capturedArgv = argv;
      writeFileSync(join(worktree, 'src', 'status.ts'), 'export function status() { return "fixed"; }\n');
      return {
        code: 0,
        signal: null,
        stdout: JSON.stringify({ exit_code: 0, exit_classification: 'success' }),
      };
    },
  });

  await launcher.launch({
    task: {
      projectKey: 'flashvenkat_nightshield-sandbox',
      path: 'src/status.ts',
      baseCommit: commit,
      issueKeys: ['ISSUE-1'],
    },
    worktree,
  });

  expect(capturedArgv).toContain('--property=PrivateNetwork=yes');
  expect(capturedArgv).toContain('--property=PrivateUsers=yes');
  expect(capturedArgv).toContain('--property=KillMode=control-group');
  expect(capturedArgv).toContain('--clearenv');
  expect(capturedArgv).toContain('--disable-userns');
  expect(capturedArgv).toContain('auto:nightshield');
  expect(capturedArgv.join(' ')).not.toContain('super-secret-do-not-leak');
});

it('supports LocalOllamaRelay as primary zero-cost local provider without credentials', async () => {
  const ollamaRelay = new LocalOllamaRelay(11434, 8);
  const { worktree, commit } = createRepo();
  let capturedArgv: readonly string[] = [];

  const launcher = createIsolatedTirionLauncher({
    authorizedForLiveInference: true,
    ollamaRelay,
    tirionBinary: '/usr/local/bin/tirion',
    nodeBinary: '/usr/local/bin/node',
    transport: async ({ argv }) => {
      capturedArgv = argv;
      writeFileSync(join(worktree, 'src', 'status.ts'), 'export function status() { return "fixed-ollama"; }\n');
      return {
        code: 0,
        signal: null,
        stdout: JSON.stringify({ exit_code: 0, exit_classification: 'success' }),
      };
    },
  });

  await launcher.launch({
    task: {
      projectKey: 'flashvenkat_nightshield-sandbox',
      path: 'src/status.ts',
      baseCommit: commit,
      issueKeys: ['ISSUE-1'],
    },
    worktree,
  });

  expect(capturedArgv).toContain('ollama');
  expect(capturedArgv).toContain('qwen2.5-coder:7b-instruct-q4_K_M');
  expect(capturedArgv).toContain('/run/nightshield/ollama.sock');
});

it('rejects unauthorized file modifications outside task.path', async () => {
  const fenceDir = mkdtempSync(join(tmpdir(), 'ns-fence-'));
  dirs.push(fenceDir);
  const adapter = new FreeLLMAPIAdapter(fenceDir, 5);
  const { worktree, commit } = createRepo();

  const launcher = createIsolatedTirionLauncher({
    authorizedForLiveInference: true,
    adapter,
    tirionBinary: '/usr/local/bin/tirion',
    nodeBinary: '/usr/local/bin/node',
    transport: async () => {
      writeFileSync(join(worktree, 'src', 'other.ts'), 'export const hacked = true;\n');
      return {
        code: 0,
        signal: null,
        stdout: JSON.stringify({ exit_code: 0, exit_classification: 'success' }),
      };
    },
  });

  await expect(launcher.launch({
    task: {
      projectKey: 'flashvenkat_nightshield-sandbox',
      path: 'src/status.ts',
      baseCommit: commit,
      issueKeys: ['ISSUE-1'],
    },
    worktree,
  })).rejects.toThrow('Unauthorized changed files');
});
