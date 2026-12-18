import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LocalCheckpointStore } from '../../src/checkpoints.ts';
import { runDiscoveryWorkflow } from '../../src/workflow.ts';

const [dir, mode] = process.argv.slice(2);
const projectKey = 'fixture';
const baseCommit = 'a'.repeat(40);
const store = new LocalCheckpointStore(dir);
if (mode === 'claimed') {
  const claim = store.claimHandoff.bind(store);
  store.claimHandoff = async key => {
    await claim(key);
    process.send('paused');
    await new Promise(() => {});
  };
}
const persist = store.onCheckpoint;
store.onCheckpoint = async (checkpoint, context) => {
  await persist(checkpoint, context);
  if (checkpoint.phase === 'after_superstep' && checkpoint.nextNodeIds.includes('engineer')) {
    await writeFile(join(dir, 'resume.json'), JSON.stringify({ workflowId: context.workflowId, workflowRunId: context.workflowRunId, checkpointId: checkpoint.id }));
    if (mode === 'before') {
      process.send('paused');
      await new Promise(() => {});
    }
  }
};
await runDiscoveryWorkflow({
  projectKey, baseCommit, operationKey: 'fixture-operation', checkpoints: store,
  currentCommit: async () => baseCommit,
  discover: async () => [{ key: 'one', rule: 'fixture', component: 'fixture:src/a.ts', message: '' }],
  worker: async () => {
    await writeFile(join(dir, 'effect'), 'worker started');
    process.send('paused');
    await new Promise(() => {});
  },
  verify: async () => {},
});
