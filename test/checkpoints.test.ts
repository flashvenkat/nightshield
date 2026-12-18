import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentWorkflowRunner, defineWorkflow, inputStep, outputStep } from '@future-agi/omega-core';
import { LocalCheckpointStore } from '../src/checkpoints.js';

const directories: string[] = [];
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'nightshield-checkpoint-'));
  directories.push(dir);
  return { dir, store: new LocalCheckpointStore(dir) };
}
afterEach(async () => { await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

describe('local native Omega checkpoints', () => {
  it('persists snapshots through onCheckpoint and resumes a stored superstep', async () => {
    const { store } = await setup();
    const workflow = defineWorkflow({ id: 'persist-test', name: 'persist', steps: [inputStep(), outputStep('output', { inputFrom: 'input' })] }).workflow;
    const input = { input: 'fixture' };
    const result = await new AgentWorkflowRunner({ onCheckpoint: store.onCheckpoint }).run(workflow, input);
    expect(result.status).toBe('succeeded');
    const checkpoint = result.checkpoints.find(item => item.phase === 'after_superstep' && item.nextNodeIds.length > 0);
    expect(checkpoint).toBeDefined();
    const loaded = await store.load({ workflowId: workflow.id, workflowRunId: result.id, checkpointId: checkpoint!.id });
    expect(loaded).toEqual(checkpoint);
    const resumed = await new AgentWorkflowRunner().resume(workflow, input, { checkpoint: loaded! });
    expect(resumed.status).toBe('succeeded');
    expect(resumed.output).toEqual(result.output);
  });

  it('fails closed on damage and does not confuse identifiers or paths', async () => {
    const { store, dir } = await setup();
    const workflow = defineWorkflow({ id: 'corrupt-test', name: 'corrupt', steps: [inputStep(), outputStep()] }).workflow;
    const result = await new AgentWorkflowRunner().run(workflow, { input: 'fixture' });
    const checkpoint = result.checkpoints[0];
    const id = { workflowId: '../unsafe', workflowRunId: result.id, checkpointId: checkpoint.id };
    await store.save(id, checkpoint);
    expect(await store.load({ ...id, workflowId: 'other' })).toBeUndefined();
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    const path = join(dir, files[0]);
    const envelope = JSON.parse(await readFile(path, 'utf8'));
    envelope.payload = envelope.payload.replace('unsafe', 'broken');
    await writeFile(path, JSON.stringify(envelope));
    await expect(store.load(id)).rejects.toThrow('Corrupt or incompatible');
    await expect(store.list()).rejects.toThrow('Corrupt or incompatible');
    const original = JSON.parse(await readFile(path, 'utf8'));
    const payload = JSON.parse(original.payload);
    payload.format = 'nightshield.omega-checkpoint.v2';
    original.payload = JSON.stringify(payload);
    original.sha256 = createHash('sha256').update(original.payload).digest('hex');
    await writeFile(path, JSON.stringify(original));
    await expect(store.load(id)).rejects.toThrow('Corrupt or incompatible');
    await writeFile(path, '{');
    await expect(store.load(id)).rejects.toThrow('Corrupt or incompatible');
    await expect(store.save({ ...id, checkpointId: 'wrong' }, checkpoint)).rejects.toThrow('mismatch');
  });

  it('durably fences concurrent and later attempts with the same operation key', async () => {
    const { store } = await setup();
    const results = await Promise.allSettled([store.claimHandoff('operation'), store.claimHandoff('operation')]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    await expect(store.claimHandoff('operation')).rejects.toThrow('reconciliation required');
    await expect(store.claimHandoff('different')).resolves.toBeUndefined();
  });

  it('propagates checkpoint persistence errors from the runner', async () => {
    const { dir } = await setup();
    const store = new LocalCheckpointStore(join(dir, 'missing'));
    const workflow = defineWorkflow({ id: 'error-test', name: 'error', steps: [inputStep(), outputStep()] }).workflow;
    await expect(new AgentWorkflowRunner({ onCheckpoint: store.onCheckpoint }).run(workflow, { input: 'fixture' })).rejects.toThrow();
  });
});
