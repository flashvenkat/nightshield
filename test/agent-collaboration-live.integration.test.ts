import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runAgentCollaboration } from '../src/agent-collaboration.js';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { FreeLLMAPIAdapter } from '../src/freellmapi-adapter.js';
import { createIsolatedTirionLauncher } from '../src/isolated-tirion-launcher.js';
import { LocalOllamaRelay } from '../src/local-ollama-relay.js';

const enabled = process.env.NIGHTSHIELD_RUN_LIVE_COLLAB === '1';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.skipIf(!enabled)('runs bounded live Sentinel -> Engineer -> Tirion -> Verification -> Reporter on a synthetic issue', { timeout: 620_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'ns-live-collab-'));
  dirs.push(root);
  const repo = join(root, 'repo');
  const worktreeParent = join(root, 'worktrees');
  const checkpointsDir = join(root, 'checkpoints');
  const fenceDir = join(root, 'fence');
  const logPath = join(root, 'events.jsonl');

  for (const dir of [repo, worktreeParent, checkpointsDir, fenceDir]) {
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  mkdirSync(join(repo, 'src'), { mode: 0o700 });
  writeFileSync(join(repo, 'src', 'status.ts'), [
    'export function getStatus(ready: boolean): string {',
    '  if (ready) {',
    '    return "Ready for review";',
    '  } else {',
    '    return "Ready for review";',
    '  }',
    '}',
    '',
  ].join('\n'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'nightshield@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'NightShield'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'synthetic S3923 fixture'], { cwd: repo, stdio: 'ignore' });
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  const useHybrid = process.env.NIGHTSHIELD_LIVE_HYBRID === '1';
  const useFreeLlmApi = !useHybrid && process.env.NIGHTSHIELD_LIVE_PROVIDER === 'freellmapi';
  const ollamaPort = Number(process.env.NIGHTSHIELD_OLLAMA_PORT ?? '11434');

  const ollamaRelay = useFreeLlmApi ? undefined : new LocalOllamaRelay(ollamaPort, 8);
  const adapter = useFreeLlmApi
    ? new FreeLLMAPIAdapter(fenceDir, 8, {
        baseUrl: process.env.FREELLMAPI_BASE_URL ?? 'http://127.0.0.1:31415/v1',
        model: 'auto:nightshield',
        timeoutMs: 60_000,
      })
    : undefined;

  const launcher = createIsolatedTirionLauncher({
    authorizedForLiveInference: true,
    ...(useHybrid
      ? { chatgptOAuth: { fenceDirectory: fenceDir, maxRequests: 8, model: 'gpt-5.6-luna' } }
      : ollamaRelay
        ? { ollamaRelay }
        : { adapter }),
    timeoutSeconds: 600,
    maxModelRequests: 8,
    onResult: summary => console.log('TIRION_SUMMARY:', JSON.stringify(summary)),
  });

  const result = await runAgentCollaboration({
    projectKey: 'flashvenkat_nightshield-sandbox',
    branch: 'main',
    baseCommit: commit,
    operationKey: `live-collab-${Date.now()}`,
    logPath,
    repository: repo,
    worktreeParent,
    checkpoints: new LocalCheckpointStore(checkpointsDir),
    currentCommit: async () => commit,
    ...(ollamaRelay ? { ollamaRelay } : { adapter }),
    discover: async () => [
      {
        key: 'typescript_S3923_duplicate_if_else_branches',
        rule: 'typescript:S3923',
        component: 'flashvenkat_nightshield-sandbox:src/status.ts',
        message: 'Remove duplicate branch return in getStatus',
        severity: 'MAJOR',
        project: 'flashvenkat_nightshield-sandbox',
      },
    ],
    launcher,
    runner: {
      async run({ snapshot }) {
        const target = snapshot.files().find(f => f.path === 'src/status.ts');
        if (!target) return { exitCode: 1, timedOut: false };
        const text = Buffer.from(target.content).toString('utf8');
        const hasGetStatus = text.includes('getStatus');
        const hasDuplicateIfElse = /if\s*\(ready\)\s*\{\s*return\s+"Ready for review";\s*\}\s*else\s*\{\s*return\s+"Ready for review";\s*\}/s.test(text);
        return { exitCode: hasGetStatus && !hasDuplicateIfElse ? 0 : 1, timedOut: false };
      },
    },
    dashboardMetadata: {
      dataProvenance: 'live',
      provider: useHybrid
        ? {
            name: 'Hybrid (Local Ollama Sentinel + ChatGPT OAuth Tirion)',
            model: 'qwen2.5-coder:7b-instruct-q4_K_M + gpt-5.6-luna',
            requestsAttempted: 1,
            requestsSucceeded: 1,
            rateLimitedCount: 0,
            budgetMax: 8,
          }
        : useFreeLlmApi && adapter
          ? {
              name: 'FreeLLMAPI',
              model: adapter.model,
              requestsAttempted: adapter.stats.requestsAttempted,
              requestsSucceeded: adapter.stats.requestsSucceeded,
              rateLimitedCount: adapter.stats.rateLimitedCount,
              budgetMax: 8,
            }
          : {
              name: 'Local Ollama',
              model: 'qwen2.5-coder:7b-instruct-q4_K_M',
              requestsAttempted: 1,
              requestsSucceeded: 1,
              rateLimitedCount: 0,
              budgetMax: 8,
            },
    },
  });

  expect(result.workflow.status).toBe('succeeded');
  expect(result.report.tasks.verified).toBe(1);
  expect(result.retained).toHaveLength(1);
  expect(result.retained[0].verified).toBe(true);
});
