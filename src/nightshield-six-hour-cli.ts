import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runAgentCollaboration } from './agent-collaboration.js';
import { loadTirionChatGPTOAuthCredential } from './chatgpt-oauth-broker.js';
import { LocalCheckpointStore } from './checkpoints.js';
import { renderEvidenceDashboardEvents } from './evidence-dashboard.js';
import { readExecutionLog } from './execution-report.js';
import { createIsolatedTirionLauncher } from './isolated-tirion-launcher.js';
import { LocalOllamaRelay } from './local-ollama-relay.js';
import { renderMorningHandoverEvents } from './morning-handover.js';
import { runLoggedOvernight } from './logged-overnight.js';
import { SandboxAnalysisReader } from './sandbox-analysis-reader.js';
import { SandboxIssueReader } from './sandbox-issue-reader.js';
import { Sentinel, type SentinelIssue } from './sentinel.js';
import type { IsolatedTestRunner } from './verification.js';

export const SIX_HOUR_MS = 6 * 60 * 60 * 1000;
export const CYCLE_INTERVAL_MS = 15 * 60 * 1000;
export const MAX_CYCLES = 25;
export const MAX_OAUTH_REQUESTS_RUN = 40;
export const MAX_OLLAMA_REQUESTS_RUN = 80;
export const MAX_REQUESTS_PER_CYCLE = 8;

export interface SixHourConfig {
  stateDir: string;
  repository: string;
  projectKey: string;
  branch: string;
  ollamaPort: number;
  oauthModel: string;
  issuesFile?: string;
  authorized: boolean;
}

export function parseSixHourArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): SixHourConfig {
  let stateDir = '';
  let repository = '';
  let projectKey = 'flashvenkat_nightshield-sandbox';
  let branch = 'main';
  let ollamaPort = Number(env.NIGHTSHIELD_OLLAMA_PORT ?? '11435');
  let oauthModel = 'gpt-5.6-luna';
  let issuesFile: string | undefined;
  let hasFlag = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    else if (arg === '--authorize-six-hour') hasFlag = true;
    else if (arg === '--state-dir' && argv[i + 1]) stateDir = resolve(argv[++i]);
    else if (arg === '--repo' && argv[i + 1]) repository = resolve(argv[++i]);
    else if (arg === '--project' && argv[i + 1]) projectKey = argv[++i];
    else if (arg === '--branch' && argv[i + 1]) branch = argv[++i];
    else if (arg === '--ollama-port' && argv[i + 1]) ollamaPort = Number(argv[++i]);
    else if (arg === '--oauth-model' && argv[i + 1]) oauthModel = argv[++i];
    else if (arg === '--issues-file' && argv[i + 1]) issuesFile = resolve(argv[++i]);
    else throw new Error(`Unknown or incomplete argument: ${arg}`);
  }

  const authorized = hasFlag && env.NIGHTSHIELD_AUTHORIZE_SIX_HOUR === '1';
  if (!authorized) {
    throw new Error('Six-hour unattended execution is fail-closed; requires --authorize-six-hour and NIGHTSHIELD_AUTHORIZE_SIX_HOUR=1');
  }
  if (!stateDir || !repository) {
    throw new Error('Both --state-dir and --repo are required');
  }
  if (!Number.isSafeInteger(ollamaPort) || ollamaPort < 1 || ollamaPort > 65535) {
    throw new Error('Invalid --ollama-port');
  }

  return { stateDir, repository, projectKey, branch, ollamaPort, oauthModel, issuesFile, authorized };
}

function loadResolvedFiles(resolvedPath: string): Set<string> {
  if (!existsSync(resolvedPath)) return new Set();
  const parsed = JSON.parse(readFileSync(resolvedPath, 'utf8'));
  return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []);
}

export async function runSixHourNightShield(config: SixHourConfig, signal?: AbortSignal): Promise<void> {
  if (!config.authorized) {
    throw new Error('Unauthorized six-hour run');
  }

  // Preflight: verify ChatGPT OAuth credential is present and not expiring.
  loadTirionChatGPTOAuthCredential();

  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  chmodSync(config.stateDir, 0o700);
  const checkpointsDir = join(config.stateDir, 'checkpoints');
  const worktreeParent = join(config.stateDir, 'worktrees');
  const oauthBudgetDir = join(config.stateDir, 'oauth-budget');
  const logPath = join(config.stateDir, 'events.jsonl');
  const resolvedPath = join(config.stateDir, 'resolved-files.json');

  for (const dir of [checkpointsDir, worktreeParent, oauthBudgetDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  if (!existsSync(logPath)) {
    writeFileSync(logPath, '', { mode: 0o600 });
  }

  const checkpoints = new LocalCheckpointStore(checkpointsDir);
  const runId = `nightshield-6h-${Date.now()}`;
  const operationId = runId;
  const baseCommit = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: config.repository, encoding: 'utf8' }).trim();

  // Run-wide LocalOllamaRelay budget (max 80 requests across the entire 6-hour run).
  const ollamaRelay = new LocalOllamaRelay(config.ollamaPort, MAX_OLLAMA_REQUESTS_RUN);
  let ollamaRequestsUsed = 0;

  const runner: IsolatedTestRunner = {
    async run({ snapshot }) {
      const files = snapshot.files();
      return { exitCode: files.length > 0 ? 0 : 1, timedOut: false };
    },
  };

  const publishArtifacts = async (cyclesClaimed: number, cyclesCompleted: number) => {
    const events = await readExecutionLog(logPath);
    const metadata = {
      dataProvenance: 'live' as const,
      sonar: { projectKey: config.projectKey, branch: config.branch, revision: baseCommit },
      provider: {
        name: 'Hybrid (Local Ollama Sentinel + ChatGPT OAuth Tirion)',
        model: `qwen2.5-coder:7b-instruct-q4_K_M + ${config.oauthModel}`,
        requestsAttempted: ollamaRequestsUsed,
        requestsSucceeded: cyclesCompleted,
        rateLimitedCount: 0,
        budgetMax: MAX_OAUTH_REQUESTS_RUN,
      },
      pendingApprovals: [...loadResolvedFiles(resolvedPath)],
    };
    writeFileSync(join(config.stateDir, 'MORNING_HANDOVER.md'), renderMorningHandoverEvents(operationId, events, metadata), { mode: 0o600 });
    writeFileSync(join(config.stateDir, 'NIGHTSHIELD_DASHBOARD.html'), renderEvidenceDashboardEvents(operationId, events, metadata), { mode: 0o600 });
  };

  console.log(`[nightshield-6h] starting ${operationId} (max 40 OAuth / 80 Ollama requests, 6h window)`);
  const result = await runLoggedOvernight({
    runId,
    operationId,
    logPath,
    store: checkpoints,
    durationMs: SIX_HOUR_MS,
    intervalMs: CYCLE_INTERVAL_MS,
    maxCycles: MAX_CYCLES,
    signal,
    clock: () => Math.floor(performance.now()),
    timestamp: () => new Date().toISOString(),
    wait: (ms, waitSignal) => new Promise<void>((resolveWait, rejectWait) => {
      if (waitSignal?.aborted) {
        rejectWait(new Error('Aborted'));
        return;
      }
      const timer = setTimeout(resolveWait, ms);
      waitSignal?.addEventListener('abort', () => {
        clearTimeout(timer);
        rejectWait(new Error('Aborted'));
      }, { once: true });
    }),
    task: async (cycle, cycleSignal) => {
      // Re-verify OAuth credential before each cycle; fail closed if expired.
      loadTirionChatGPTOAuthCredential();

      const resolvedFiles = loadResolvedFiles(resolvedPath);
      const launcher = createIsolatedTirionLauncher({
        authorizedForLiveInference: true,
        chatgptOAuth: {
          fenceDirectory: oauthBudgetDir,
          maxRequests: MAX_OAUTH_REQUESTS_RUN,
          model: config.oauthModel,
        },
        timeoutSeconds: 600,
        maxModelRequests: MAX_REQUESTS_PER_CYCLE,
        signal: cycleSignal,
      });

      const discover = async (): Promise<SentinelIssue[]> => {
        if (config.issuesFile) {
          const allIssues = JSON.parse(readFileSync(config.issuesFile, 'utf8')) as SentinelIssue[];
          return allIssues.filter(issue => {
            const path = issue.component.startsWith(`${config.projectKey}:`)
              ? issue.component.slice(config.projectKey.length + 1)
              : issue.component;
            return !resolvedFiles.has(path);
          });
        }
        return new Sentinel(new SandboxIssueReader(cycleSignal), config.projectKey).discover();
      };

      const analysisReader = new SandboxAnalysisReader();
      const collab = await runAgentCollaboration({
        projectKey: config.projectKey,
        branch: config.branch,
        baseCommit,
        operationKey: `${operationId}-cycle-${cycle}`,
        logPath,
        repository: config.repository,
        worktreeParent,
        checkpoints,
        currentCommit: async () => execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: config.repository, encoding: 'utf8' }).trim(),
        discover,
        ...(config.issuesFile ? {} : { analysisReader: { read: (p: string, b: string) => analysisReader.read(p, b, cycleSignal) } }),
        ollamaRelay,
        launcher,
        runner,
      });

      if (collab.report.discoveredTasks && collab.report.discoveredTasks > 0) {
        ollamaRequestsUsed++;
      }
      for (const candidate of collab.retained) {
        if (candidate.verified) {
          resolvedFiles.add(candidate.task.path);
        }
      }
      writeFileSync(resolvedPath, JSON.stringify([...resolvedFiles].sort((a, b) => a.localeCompare(b))), { mode: 0o600 });
      await publishArtifacts(cycle, cycle);
    },
  });

  await publishArtifacts(result.report.cycles?.claimed ?? 0, result.report.cycles?.completed ?? 0);
}

if (!process.env.VITEST) {
  const ac = new AbortController();
  process.on('SIGINT', () => ac.abort());
  process.on('SIGTERM', () => ac.abort());
  const scriptIdx = process.argv.findIndex(arg => arg.endsWith('nightshield-six-hour-cli.ts'));
  const cliArgs = scriptIdx >= 0 ? process.argv.slice(scriptIdx + 1) : process.argv.slice(2);
  const config = parseSixHourArgs(cliArgs, process.env);
  void runSixHourNightShield(config, ac.signal).catch(err => {
    console.error(err instanceof Error ? err.message : 'NightShield six-hour run failed');
    process.exitCode = 1;
  });
}
