import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { MAX_TERMINATION_OPERATION_ID_LENGTH, terminateCgroupOnce } from '../src/cgroup-termination-once.js';
import type { CgroupTerminationTransport } from '../src/cgroup-termination.js';

const directories: string[] = [];
const options = { timeoutMs: 1000, pollIntervalMs: 1, maxReads: 1 };
const ambiguous = { state: 'ambiguous' };
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'nightshield-once-'));
  directories.push(directory);
  return { directory, store: new LocalCheckpointStore(directory) };
}
function transport() {
  return {
    kill: vi.fn(async (_signal: AbortSignal) => {}),
    readEvents: vi.fn(async (_maxBytes: number, _signal: AbortSignal) => 'populated 0\n'),
  } satisfies CgroupTerminationTransport;
}
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });

describe('durable cgroup termination fence', () => {
  it('claims a domain-separated key before kill; success and restart do not permit another kill', async () => {
    const { directory, store } = await setup();
    const claim = vi.spyOn(store, 'claimHandoff');
    const t = transport();
    t.kill.mockImplementationOnce(async () => { expect(claim).toHaveResolved(); });
    expect(await terminateCgroupOnce(store, 'op', t, options)).toEqual({ state: 'empty observed' });
    expect(claim).toHaveBeenCalledWith(JSON.stringify(['nightshield.cgroup-termination-once.v1', 'op']));
    expect(await terminateCgroupOnce(new LocalCheckpointStore(directory), 'op', t, options)).toEqual(ambiguous);
    expect(t.kill).toHaveBeenCalledTimes(1);
    expect(t.readEvents).toHaveBeenCalledTimes(1);
    await expect(store.claimHandoff('op')).resolves.toBeUndefined();
  });

  it('allows only one concurrent claimant, including separate store instances', async () => {
    const { directory } = await setup();
    const t = transport();
    const results = await Promise.all(Array.from({ length: 12 }, () => terminateCgroupOnce(new LocalCheckpointStore(directory), 'same', t, options)));
    expect(results.filter(result => result.state === 'empty observed')).toHaveLength(1);
    expect(results.filter(result => result.state === 'ambiguous')).toHaveLength(11);
    expect(t.kill).toHaveBeenCalledTimes(1);
  });

  it('fails closed on claim errors, including an error after a durable claim', async () => {
    const { store } = await setup();
    const t = transport();
    const claim = store.claimHandoff.bind(store);
    vi.spyOn(store, 'claimHandoff').mockImplementationOnce(async key => { await claim(key); throw new Error('post-claim error'); });
    expect(await terminateCgroupOnce(store, 'op', t, options)).toEqual(ambiguous);
    expect(await terminateCgroupOnce(store, 'op', t, options)).toEqual(ambiguous);
    expect(t.kill).not.toHaveBeenCalled();
    expect(t.readEvents).not.toHaveBeenCalled();
    const missing = new LocalCheckpointStore('/nonexistent/nightshield-test-directory');
    expect(await terminateCgroupOnce(missing, 'op', t, options)).toEqual(ambiguous);
    expect(t.kill).not.toHaveBeenCalled();
  });

  it('treats a partial fence as ambiguous without removing it', async () => {
    const { directory, store } = await setup();
    await store.claimHandoff(JSON.stringify(['nightshield.cgroup-termination-once.v1', 'op']));
    const [name] = await readdir(directory);
    await writeFile(join(directory, name), '');
    const t = transport();
    expect(await terminateCgroupOnce(store, 'op', t, options)).toEqual(ambiguous);
    expect(await readFile(join(directory, name), 'utf8')).toBe('');
    expect(t.kill).not.toHaveBeenCalled();
  });

  it.each(['kill', 'readEvents'] as const)('never retries after %s fails', async failure => {
    const { directory, store } = await setup();
    const t = transport();
    t[failure].mockRejectedValueOnce(new Error('failure'));
    expect(await terminateCgroupOnce(store, 'op', t, options)).toEqual(ambiguous);
    expect(await terminateCgroupOnce(new LocalCheckpointStore(directory), 'op', t, options)).toEqual(ambiguous);
    expect(t.kill).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid options before creating a durable fence', async () => {
    const { store } = await setup();
    const t = transport();
    const claim = vi.spyOn(store, 'claimHandoff');
    await expect(terminateCgroupOnce(store, 'op', t, { ...options, timeoutMs: 0 })).rejects.toThrow(RangeError);
    expect(claim).not.toHaveBeenCalled();
    expect(await terminateCgroupOnce(store, 'op', t, options)).toEqual({ state: 'empty observed' });
  });

  it('keeps the fence even when termination fails before kill', async () => {
    const { directory, store } = await setup();
    const t = transport();
    expect(await terminateCgroupOnce(store, 'op', t, { ...options, now: () => { throw new Error('clock'); } })).toEqual(ambiguous);
    expect(await terminateCgroupOnce(new LocalCheckpointStore(directory), 'op', t, options)).toEqual(ambiguous);
    expect(t.kill).not.toHaveBeenCalled();
    expect(t.readEvents).not.toHaveBeenCalled();
  });

  it('fences different operation IDs independently and rejects invalid IDs before claim', async () => {
    const { store } = await setup();
    const t = transport();
    const claim = vi.spyOn(store, 'claimHandoff');
    for (const id of ['', 'x'.repeat(MAX_TERMINATION_OPERATION_ID_LENGTH + 1)]) {
      await expect(terminateCgroupOnce(store, id, t, options)).rejects.toThrow(RangeError);
    }
    expect(claim).not.toHaveBeenCalled();
    expect(await terminateCgroupOnce(store, 'a', t, options)).toEqual({ state: 'empty observed' });
    expect(await terminateCgroupOnce(store, 'b', t, options)).toEqual({ state: 'empty observed' });
    expect(t.kill).toHaveBeenCalledTimes(2);
  });

  it('survives SIGKILL after claim and a new process does not kill again', async () => {
    const { directory } = await setup();
    const args = ['node_modules/vite-node/vite-node.mjs', 'test/fixtures/cgroup-termination-once-child.ts', directory];
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      let output = '';
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('child did not reach kill')), 10000);
        child.stdout.on('data', chunk => {
          output += chunk.toString();
          if (output.includes('KILL_STARTED\n')) { clearTimeout(timer); resolve(); }
        });
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('exit', () => { clearTimeout(timer); reject(new Error('child exited before kill')); });
      });
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      expect((await exited)[1]).toBe('SIGKILL');
      const restarted = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let result = '';
      restarted.stdout.on('data', chunk => { result += chunk.toString(); });
      const [code] = await once(restarted, 'exit');
      expect(code).toBe(0);
      expect(JSON.parse(result)).toEqual(ambiguous);
      expect(await readFile(join(directory, 'kills'), 'utf8')).toBe('kill\n');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 20000);
});
