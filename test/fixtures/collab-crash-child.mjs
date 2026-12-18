import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LocalCheckpointStore } from '../../src/checkpoints.ts';
import { runAgentCollaboration } from '../../src/agent-collaboration.ts';

const [mode, repo, worktreeParent, checkpointsDir, logPath, markerPath, baseCommit, resumeJsonPath] = process.argv.slice(2);
const store = new LocalCheckpointStore(checkpointsDir);

if (mode === 'crash-after-sentinel') {
  const orig = store.onCheckpoint;
  store.onCheckpoint = async (checkpoint, context) => {
    await orig(checkpoint, context);
    if (checkpoint.phase === 'after_superstep' && checkpoint.nextNodeIds?.includes('engineer')) {
      writeFileSync(resumeJsonPath, JSON.stringify({
        workflowId: context.workflowId,
        workflowRunId: context.workflowRunId,
        checkpointId: checkpoint.id,
      }));
      process.send?.('sentinel_done');
      await new Promise(() => {}); // Hang until SIGKILL
    }
  };
}

const resume = mode === 'resume'
  ? JSON.parse(await import('node:fs/promises').then(m => m.readFile(resumeJsonPath, 'utf8')))
  : undefined;

const result = await runAgentCollaboration({
  projectKey: 'flashvenkat_nightshield-sandbox',
  baseCommit,
  operationKey: 'real-process-crash-demo',
  logPath,
  repository: repo,
  worktreeParent,
  checkpoints: store,
  resume,
  currentCommit: async () => baseCommit,
  discover: async () => {
    // Append a line to markerPath every time sentinel_discover actually executes.
    writeFileSync(markerPath, 'DISCOVERED\n', { flag: 'a' });
    return [
      { key: 'CRASH-DEMO-1', rule: 'typescript:S3923', component: 'flashvenkat_nightshield-sandbox:src/status.ts', message: 'Fix', severity: 'MAJOR', project: 'flashvenkat_nightshield-sandbox' },
    ];
  },
  launcher: {
    async launch({ worktree }) {
      writeFileSync(join(worktree, 'src', 'status.ts'), 'export function ok() { return false; }\n');
    },
  },
  runner: { async run() { return { exitCode: 0, timedOut: false }; } },
});

console.log('RESUME_STATUS:', result.workflow.status);
