import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runAgentCollaboration } from '../src/agent-collaboration.js';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { readExecutionLog } from '../src/execution-report.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempRepo(): { root: string; repo: string; worktreeParent: string; checkpointsDir: string; logPath: string; commit: string } {
  const root = mkdtempSync(join(tmpdir(), 'ns-collab-'));
  dirs.push(root);
  const repo = join(root, 'repo');
  const worktreeParent = join(root, 'worktrees');
  const checkpointsDir = join(root, 'checkpoints');
  const logPath = join(root, 'events.jsonl');
  mkdirSync(repo, { mode: 0o700 });
  mkdirSync(worktreeParent, { mode: 0o700 });
  mkdirSync(checkpointsDir, { mode: 0o700 });
  mkdirSync(join(repo, 'src'), { mode: 0o700 });
  writeFileSync(join(repo, 'src', 'status.ts'), 'export function ok() { return true; }\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  return { root, repo, worktreeParent, checkpointsDir, logPath, commit };
}

it('executes Sentinel -> Engineer -> Verification -> Reporter through Omega workflow and records full evidence', async () => {
  const { repo, worktreeParent, checkpointsDir, logPath, commit } = createTempRepo();
  const checkpoints = new LocalCheckpointStore(checkpointsDir);
  const eventsSeen: string[] = [];

  const result = await runAgentCollaboration({
    projectKey: 'flashvenkat_nightshield-sandbox',
    branch: 'main',
    baseCommit: commit,
    operationKey: 'collab-op-1',
    logPath,
    repository: repo,
    worktreeParent,
    checkpoints,
    currentCommit: async () => commit,
    discover: async () => [
      { key: 'ISSUE-2', rule: 'typescript:S3923', component: 'flashvenkat_nightshield-sandbox:src/status.ts', message: 'Duplicate branch', severity: 'MINOR', project: 'flashvenkat_nightshield-sandbox' },
      { key: 'ISSUE-1', rule: 'typescript:S3516', component: 'flashvenkat_nightshield-sandbox:src/status.ts', message: 'Same return', severity: 'CRITICAL', project: 'flashvenkat_nightshield-sandbox' },
    ],
    launcher: {
      async launch({ task, worktree }) {
        eventsSeen.push(`engineer:${task.path}`);
        writeFileSync(join(worktree, 'src', 'status.ts'), 'export function ok() { return false; }\n');
      },
    },
    runner: {
      async run() {
        eventsSeen.push('verification:run');
        return { exitCode: 0, timedOut: false };
      },
    },
    dashboardMetadata: {
      dataProvenance: 'simulated',
      sonar: {
        projectKey: 'flashvenkat_nightshield-sandbox',
        branch: 'main',
        revision: commit,
        qualityGate: 'OK',
      },
      provider: {
        name: 'FreeLLMAPI',
        model: 'auto:nightshield',
        requestsAttempted: 1,
        requestsSucceeded: 1,
        rateLimitedCount: 0,
        budgetMax: 10,
      },
      pendingApprovals: ['collab-op-1'],
    },
  });

  expect(result.workflow.status).toBe('succeeded');
  expect(eventsSeen).toEqual(['engineer:src/status.ts', 'verification:run']);
  expect(result.retained).toHaveLength(1);
  expect(result.retained[0].verified).toBe(true);
  expect(result.report.status).toBe('completed');
  expect(result.report.discoveredIssues).toBe(2);
  expect(result.report.discoveredTasks).toBe(1);
  expect(result.report.tasks).toEqual({ started: 1, verified: 1, failed: 0 });
  expect(result.handover).toContain('Data provenance: simulated');
  expect(result.dashboard).toContain('SIMULATED');
  expect(result.dashboard).toContain('Sentinel (Discovery)');
  expect(result.dashboard).toContain('FreeLLMAPI');
  // Original repo remains untouched.
  expect(readFileSync(join(repo, 'src', 'status.ts'), 'utf8')).toContain('return true');

  const log = await readExecutionLog(logPath);
  expect(log.map(e => e.type)).toEqual([
    'run_started',
    'issue_discovery_completed',
    'discovery_completed',
    'task_started',
    'task_verified',
    'run_completed',
  ]);
});

it('fails closed when no secure Engineer launcher is supplied and records reconciliation_required', async () => {
  const { repo, worktreeParent, checkpointsDir, logPath, commit } = createTempRepo();
  const checkpoints = new LocalCheckpointStore(checkpointsDir);

  await expect(runAgentCollaboration({
    projectKey: 'flashvenkat_nightshield-sandbox',
    baseCommit: commit,
    operationKey: 'collab-op-fail-closed',
    logPath,
    repository: repo,
    worktreeParent,
    checkpoints,
    currentCommit: async () => commit,
    discover: async () => [
      { key: 'ISSUE-1', rule: 'typescript:S3923', component: 'flashvenkat_nightshield-sandbox:src/status.ts', message: 'Duplicate branch', severity: 'MAJOR', project: 'flashvenkat_nightshield-sandbox' },
    ],
    runner: {
      async run() {
        return { exitCode: 0, timedOut: false };
      },
    },
  })).rejects.toThrow('Secure Tirion launch unavailable');

  const log = await readExecutionLog(logPath);
  expect(log.some(e => e.type === 'task_failed')).toBe(true);
  expect(log.some(e => e.type === 'reconciliation_required')).toBe(true);

  // Re-running with the same operationKey is permanently refused by the handoff fence.
  await expect(runAgentCollaboration({
    projectKey: 'flashvenkat_nightshield-sandbox',
    baseCommit: commit,
    operationKey: 'collab-op-fail-closed',
    logPath,
    repository: repo,
    worktreeParent,
    checkpoints,
    currentCommit: async () => commit,
    discover: async () => [],
    runner: { async run() { return { exitCode: 0, timedOut: false }; } },
  })).rejects.toThrow();
});

it('resumes from checkpoint after interruption without replaying completed sentinel discovery', async () => {
  const { repo, worktreeParent, checkpointsDir, logPath, commit } = createTempRepo();
  const resumeCheckpointsDir = mkdtempSync(join(tmpdir(), 'ns-resume-cp-'));
  dirs.push(resumeCheckpointsDir);
  const firstStore = new LocalCheckpointStore(checkpointsDir);
  const resumeStore = new LocalCheckpointStore(resumeCheckpointsDir);
  let crashDiscoverCalls = 0;
  let savedId: { workflowId: string; workflowRunId: string; checkpointId: string } | undefined;

  const origOnCheckpoint = firstStore.onCheckpoint;
  firstStore.onCheckpoint = async (checkpoint: any, context: any) => {
    await origOnCheckpoint(checkpoint, context);
    if (checkpoint.phase === 'after_superstep' && checkpoint.nextNodeIds?.includes('engineer')) {
      savedId = { workflowId: context.workflowId, workflowRunId: context.workflowRunId, checkpointId: checkpoint.id };
      await resumeStore.onCheckpoint(checkpoint, context);
    } else if (!savedId) {
      await resumeStore.onCheckpoint(checkpoint, context);
    }
  };

  await runAgentCollaboration({
    projectKey: 'flashvenkat_nightshield-sandbox',
    baseCommit: commit,
    operationKey: 'collab-op-first',
    logPath,
    repository: repo,
    worktreeParent,
    checkpoints: firstStore,
    currentCommit: async () => commit,
    discover: async () => {
      crashDiscoverCalls++;
      return [
        { key: 'ISSUE-R1', rule: 'typescript:S3923', component: 'flashvenkat_nightshield-sandbox:src/status.ts', message: 'Duplicate branch', severity: 'MAJOR', project: 'flashvenkat_nightshield-sandbox' },
      ];
    },
    launcher: {
      async launch({ worktree }) {
        writeFileSync(join(worktree, 'src', 'status.ts'), 'export function ok() { return false; }\n');
      },
    },
    runner: { async run() { return { exitCode: 0, timedOut: false }; } },
  });

  expect(crashDiscoverCalls).toBe(1);
  expect(savedId).toBeDefined();

  // Resume from the sentinel-completed checkpoint in a fresh operation log: sentinel_discover must NOT replay!
  const resumedLogPath = join(resumeCheckpointsDir, 'events.jsonl');
  const resumed = await runAgentCollaboration({
    projectKey: 'flashvenkat_nightshield-sandbox',
    baseCommit: commit,
    operationKey: 'collab-op-first',
    logPath: resumedLogPath,
    repository: repo,
    worktreeParent,
    checkpoints: resumeStore,
    resume: savedId as any,
    currentCommit: async () => commit,
    discover: async () => {
      crashDiscoverCalls++;
      return [];
    },
    launcher: {
      async launch({ worktree }) {
        writeFileSync(join(worktree, 'src', 'status.ts'), 'export function ok() { return false; }\n');
      },
    },
    runner: { async run() { return { exitCode: 0, timedOut: false }; } },
  });

  expect(crashDiscoverCalls).toBe(1);
  expect(resumed.workflow.status).toBe('succeeded');
  expect(resumed.report.tasks.verified).toBe(1);
});
