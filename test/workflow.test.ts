import { describe, expect, it, vi } from 'vitest';
import { groupIssues, runDiscoveryWorkflow as runWorkflow } from '../src/workflow.js';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach } from 'vitest';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function runDiscoveryWorkflow(options: Omit<Parameters<typeof runWorkflow>[0], 'checkpoints' | 'operationKey'>) {
  const dir = await mkdtemp(join(tmpdir(), 'nightshield-workflow-'));
  directories.push(dir);
  return runWorkflow({ ...options, checkpoints: new LocalCheckpointStore(dir), operationKey: randomUUID() });
}
import { CommandSubagentRunner, type Sandbox } from '@future-agi/omega-core';
import { buildOllamaTirionProfileFixture, buildTirionProfile, validateTirionResult } from '../src/engineer.js';

const projectKey = 'flashvenkat_nightshield-sandbox';
const baseCommit = '42b29609c5cee282eab7426d51364c953258d594';
const issue = (key: string) => ({ key, rule: 'typescript:S3923', component: `${projectKey}:src/status.ts`, project: projectKey, message: 'untrusted issue text' });

describe('native Omega handoff', () => {
  for (const mode of ['before', 'claimed', 'worker'] as const) {
    it(`recovers after process termination ${mode === 'before' ? 'before handoff' : mode === 'claimed' ? 'after the fence but before worker entry' : 'during an ambiguous worker effect'}`, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'nightshield-crash-'));
      directories.push(dir);
      const child = fork(fileURLToPath(new URL('./fixtures/workflow-crash.mjs', import.meta.url)), [dir, mode], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: ['--experimental-transform-types'] });
      try {
        const message = await Promise.race([
          once(child, 'message'),
          once(child, 'exit').then(([code]) => { throw new Error(`Fixture exited early: ${code}`); }),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Fixture timed out')), 10000)),
        ]);
        expect(message[0]).toBe('paused');
      } finally {
        child.kill('SIGKILL');
        if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
      }
      const resume = JSON.parse(await readFile(join(dir, 'resume.json'), 'utf8'));
      const snapshots = await new LocalCheckpointStore(dir).list();
      expect(snapshots.some(snapshot => JSON.stringify(snapshot.id) === JSON.stringify(resume))).toBe(true);
      const worker = vi.fn();
      const discover = vi.fn();
      const result = await runWorkflow({ projectKey: 'fixture', baseCommit: 'a'.repeat(40), operationKey: 'fixture-operation', checkpoints: new LocalCheckpointStore(dir), resume, currentCommit: async () => 'a'.repeat(40), discover, worker, verify: async () => {} });
      expect(discover).not.toHaveBeenCalled();
      if (mode === 'before') {
        expect(result.status).toBe('succeeded');
        expect(worker).toHaveBeenCalledOnce();
        expect(worker.mock.calls[0][0].issueKeys).toEqual(['one']);
        const repeated = await runWorkflow({ projectKey: 'fixture', baseCommit: 'a'.repeat(40), operationKey: 'fixture-operation', checkpoints: new LocalCheckpointStore(dir), resume, currentCommit: async () => 'a'.repeat(40), discover, worker, verify: async () => {} });
        expect(repeated.status).not.toBe('succeeded');
        expect(worker).toHaveBeenCalledOnce();
      } else {
        if (mode === 'worker') expect(await readFile(join(dir, 'effect'), 'utf8')).toBe('worker started');
        else await expect(readFile(join(dir, 'effect'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
        expect(result.status).not.toBe('succeeded');
        expect(worker).not.toHaveBeenCalled();
      }
      await expect(runWorkflow({ projectKey: 'fixture', baseCommit: 'a'.repeat(40), operationKey: 'different', checkpoints: new LocalCheckpointStore(dir), resume, currentCommit: async () => 'a'.repeat(40), discover, worker, verify: async () => {} })).rejects.toThrow('identity mismatch');
    }, 15000);
  }
  it('groups same-file findings and preserves issue IDs without duplicates', () => {
    expect(groupIssues(projectKey, baseCommit, [issue('two'), issue('one'), issue('one')])).toEqual([{ projectKey, path: 'src/status.ts', baseCommit, issueKeys: ['one', 'two'] }]);
  });
  it('runs Sentinel discovery and hands its grouped task to the worker', async () => {
    const worker = vi.fn();
    const result = await runDiscoveryWorkflow({ projectKey, baseCommit, currentCommit: async () => baseCommit, discover: async () => [issue('two'), issue('one')], worker, verify: async () => {} });
    expect(result.status, JSON.stringify(result)).toBe('succeeded');
    expect(worker).toHaveBeenCalledOnce();
    expect(worker.mock.calls[0][0].issueKeys).toEqual(['one', 'two']);
  });
  it('hands grouped findings through Omega to a mocked command sandbox', async () => {
    const run = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '{"exit_code":0,"exit_classification":"success"}', stderr: '', timedOut: false });
    const sandbox: Sandbox = { mode: 'remote', run, readFile: async () => '', writeFile: async () => {}, listFiles: async () => [] };
    const runner = new CommandSubagentRunner();
    const profile = buildTirionProfile({ executable: '/opt/tirion', worktree: '/work/repo', promptFile: '/work/task.txt', providerProfile: 'google', model: 'gemini-3.8-flash', timeoutSeconds: 30 });
    const ids = ['AaKBoIkuqL_06fsmpIpd', 'AaKBoIkuqL_06fsmpIpe'];
    const result = await runDiscoveryWorkflow({ projectKey, baseCommit, currentCommit: async () => baseCommit, discover: async () => ids.map(issue), worker: async (task) => {
      expect(task.issueKeys).toEqual(ids);
      const outcome = await runner.run({ task: 'fixture task', profile, sandbox, previewChars: 0, traceValueFree: true });
      validateTirionResult(outcome.stdout, outcome.exitCode);
    }, verify: async () => {} });
    expect(result.status).toBe('succeeded');
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0][0].command).toBe('/opt/tirion');
  });
  it('passes the Ollama fixture through Omega with a mocked command sandbox only', async () => {
    const run = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '{"exit_code":0,"exit_classification":"success"}', stderr: '', timedOut: false });
    const sandbox: Sandbox = { mode: 'remote', run, readFile: async () => '', writeFile: async () => {}, listFiles: async () => [] };
    const runner = new CommandSubagentRunner();
    const profile = buildOllamaTirionProfileFixture({ executable: '/opt/tirion', worktree: '/work/repo', promptFile: '/work/task.txt', timeoutSeconds: 30 });
    const result = await runDiscoveryWorkflow({ projectKey, baseCommit, currentCommit: async () => baseCommit, discover: async () => [issue('one')], worker: async () => {
      const outcome = await runner.run({ task: 'fixture task', profile, sandbox, previewChars: 0, traceValueFree: true });
      validateTirionResult(outcome.stdout, outcome.exitCode);
    }, verify: async () => {} });
    expect(result.status).toBe('succeeded');
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--build-provider-profile', 'ollama', '--build-base-model', 'qwen2.5-coder:7b-instruct-q4_K_M']));
  });
  it('fails the workflow when independent verification fails', async () => {
    const worker = vi.fn();
    const result = await runDiscoveryWorkflow({ projectKey, baseCommit, currentCommit: async () => baseCommit, discover: async () => [issue('one')], worker, verify: async () => { throw new Error('Tests failed'); } });
    expect(worker).toHaveBeenCalledOnce();
    expect(result.status).not.toBe('succeeded');
  });
  it('fails closed when the commit is stale', async () => {
    const worker = vi.fn();
    const result = await runDiscoveryWorkflow({ projectKey, baseCommit, currentCommit: async () => 'a'.repeat(40), discover: async () => [issue('one')], worker, verify: async () => {} });
    expect(result.status).not.toBe('succeeded');
    expect(worker).not.toHaveBeenCalled();
  });
  it('rejects empty stable issue IDs', () => {
    expect(() => groupIssues(projectKey, baseCommit, [issue('')])).toThrow('Invalid issue identity');
  });
  it('does not allow a worker to alter the verified task identity', async () => {
    const verify = vi.fn();
    const result = await runDiscoveryWorkflow({ projectKey, baseCommit, currentCommit: async () => baseCommit, discover: async () => [issue('one')], worker: async task => { task.issueKeys.push('injected'); }, verify });
    expect(result.status).not.toBe('succeeded');
    expect(verify).not.toHaveBeenCalled();
  });
  it('checks freshness again after the worker before verification', async () => {
    const verify = vi.fn();
    const currentCommit = vi.fn().mockResolvedValueOnce(baseCommit).mockResolvedValueOnce(baseCommit).mockResolvedValueOnce('b'.repeat(40));
    const result = await runDiscoveryWorkflow({ projectKey, baseCommit, currentCommit, discover: async () => [issue('one')], worker: async () => {}, verify });
    expect(result.status).not.toBe('succeeded');
    expect(verify).not.toHaveBeenCalled();
  });
  it('rejects duplicate issue IDs with conflicting files', () => {
    expect(() => groupIssues(projectKey, baseCommit, [issue('same'), { ...issue('same'), component: `${projectKey}:src/other.ts` }])).toThrow('Conflicting');
  });
  it('rejects a base that changes before worker handoff', async () => {
    const worker = vi.fn();
    const currentCommit = vi.fn().mockResolvedValueOnce(baseCommit).mockResolvedValueOnce('b'.repeat(40));
    const result = await runDiscoveryWorkflow({ projectKey, baseCommit, currentCommit, discover: async () => [issue('one')], worker, verify: async () => {} });
    expect(result.status).not.toBe('succeeded');
    expect(worker).not.toHaveBeenCalled();
  });
  it('rejects unsafe paths', () => {
    expect(() => groupIssues(projectKey, baseCommit, [{ ...issue('one'), component: `${projectKey}:../secret` }])).toThrow('Unsafe');
  });
});
