import { describe, expect, it } from 'vitest';
import { AgentWorkflowRunner, CommandSubagentRunner, SubagentSupervisor, defineWorkflow, inputStep, outputStep } from '@future-agi/omega-core';
import { createOmega } from '@future-agi/omega-sdk';
import { InMemoryMemoryStore } from '@future-agi/omega-memory';
import { runTirionFixture } from '../src/tirion-adapter.js';
import { resolve } from 'node:path';

const fixture = resolve('test/fixtures/tirion-fixture.mjs');

describe('pinned Omega compatibility', () => {
  it('exports the required runtime APIs', () => {
    for (const value of [AgentWorkflowRunner, CommandSubagentRunner, SubagentSupervisor, defineWorkflow, inputStep, outputStep, createOmega, InMemoryMemoryStore]) expect(typeof value).toBe('function');
  });
  it('executes a native workflow without a model', async () => {
    const workflow = defineWorkflow({ id: 'compatibility', name: 'Compatibility', steps: [inputStep(), outputStep('output', { inputFrom: 'input' })] }).workflow;
    const result = await new AgentWorkflowRunner().run(workflow, { input: 'local fixture' });
    expect(result.status).toBe('succeeded');
    expect(result.checkpoints.length).toBeGreaterThan(0);
  });
});

describe('Tirion headless adapter fixture', () => {
  it('passes a literal prompt and fail-on-ask without inheriting secrets', async () => {
    process.env.NIGHTSHIELD_TEST_SECRET = 'fixture-secret';
    try {
      const result = await runTirionFixture(process.execPath, [fixture], 'literal ; $(never-run)', process.cwd());
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ prompt: 'literal ; $(never-run)', inheritedSecret: null });
    } finally { delete process.env.NIGHTSHIELD_TEST_SECRET; }
  });
  it('returns a non-zero worker exit', async () => {
    expect((await runTirionFixture(process.execPath, [fixture], 'fail', process.cwd())).code).toBe(7);
  });
  it('terminates a timed-out worker', async () => {
    await expect(runTirionFixture(process.execPath, [fixture], 'hang', process.cwd(), 100)).rejects.toThrow('timed out');
  });
  it('rejects empty tasks', async () => {
    await expect(runTirionFixture(process.execPath, [fixture], ' ', process.cwd())).rejects.toThrow('empty');
  });
});
