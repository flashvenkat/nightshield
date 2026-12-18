import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { runHostSupervisorFixture, type FixtureTransport } from '../src/host-supervisor-fixture.js';

const directories: string[] = [];
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'host-supervisor-fixture-'));
  directories.push(dir);
  return { dir, store: new LocalCheckpointStore(dir) };
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
const ok: FixtureTransport = async () => ({ code: 0, signal: null });

describe('host supervisor fixture (transport mocked, never runs systemd)', () => {
  it('claims before transport and constructs only the fixed command and properties', async () => {
    const { dir, store } = await setup();
    const id = '../untrusted unit name';
    const hash = createHash('sha256').update(JSON.stringify(['nightshield.host-supervisor-fixture.v1', id])).digest('hex');
    const transport = vi.fn<FixtureTransport>(async argv => {
      expect(await readdir(dir)).toHaveLength(1);
      expect(argv).toEqual([
        '--user', '--wait', `--unit=nightshield-fixture-${hash}.service`,
        '--property=Delegate=yes', '--property=KillMode=control-group', '--property=ExitType=main',
        '--property=RuntimeMaxSec=10', '--property=TimeoutStopSec=2', '--property=SendSIGKILL=yes',
        '/usr/bin/sleep', '5',
      ]);
      return { code: 0, signal: null };
    });
    expect(await runHostSupervisorFixture(store, { operationId: id, sleepSeconds: 5 }, transport)).toEqual({ state: 'observed-completion' });
    expect(transport).toHaveBeenCalledOnce();
  });

  it('constructs a fixed Bubblewrap-wrapped sleep fixture without arbitrary arguments', async () => {
    const { store } = await setup();
    const transport = vi.fn<FixtureTransport>(async argv => {
      expect(argv.slice(-24)).toEqual([
        '/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent',
        '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
        '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--clearenv', '--', '/usr/bin/sleep', '1',
      ]);
      return { code: 0, signal: null };
    });
    expect(await runHostSupervisorFixture(store, { operationId: 'isolated', sleepSeconds: 1, bubblewrap: true }, transport)).toEqual({ state: 'observed-completion' });
  });

  it('rejects out-of-bounds input and arbitrary command or environment before claiming', async () => {
    const { dir, store } = await setup();
    const transport = vi.fn(ok);
    for (const value of [0, -1, 6, 1.5, NaN, Infinity, '1']) {
      await expect(runHostSupervisorFixture(store, { operationId: 'id', sleepSeconds: value as number }, transport)).rejects.toThrow('Invalid fixture input');
    }
    for (const input of [
      { operationId: '', sleepSeconds: 1 }, { operationId: 'x'.repeat(257), sleepSeconds: 1 },
      { operationId: 'id', sleepSeconds: 1, command: '/bin/sh' },
      { operationId: 'id', sleepSeconds: 1, env: { SECRET: 'x' } },
      { operationId: 'id', sleepSeconds: 1, bubblewrap: 'true' as unknown as boolean },
    ]) await expect(runHostSupervisorFixture(store, input, transport)).rejects.toThrow('Invalid fixture input');
    expect(transport).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
    expect(await runHostSupervisorFixture(store, { operationId: 'min', sleepSeconds: 1 }, transport)).toEqual({ state: 'observed-completion' });
  });

  it('permanently fences concurrent and restarted attempts, even after success', async () => {
    const { dir, store } = await setup();
    const transport = vi.fn(ok);
    const input = { operationId: 'same', sleepSeconds: 1 };
    const results = await Promise.all(Array.from({ length: 5 }, () => runHostSupervisorFixture(store, input, transport)));
    expect(results.filter(x => x.state === 'observed-completion')).toHaveLength(1);
    expect(results.filter(x => x.state === 'ambiguous')).toHaveLength(4);
    expect(await runHostSupervisorFixture(new LocalCheckpointStore(dir), input, transport)).toEqual({ state: 'ambiguous' });
    expect(transport).toHaveBeenCalledOnce();
    expect(await runHostSupervisorFixture(store, { ...input, operationId: 'another' }, transport)).toEqual({ state: 'observed-completion' });
  });

  it('redacts exceptions and CLI failures and retains every claim', async () => {
    const { dir, store } = await setup();
    const transports: FixtureTransport[] = [
      () => { throw new Error('secret output'); },
      async () => { throw new Error('secret output'); },
      async () => ({ code: 1, signal: null }),
      async () => ({ code: null, signal: 'SIGKILL' }),
      async () => ({ code: null, signal: null }),
    ];
    for (const [index, transport] of transports.entries()) {
      const input = { operationId: `failure-${index}`, sleepSeconds: 1 };
      const result = await runHostSupervisorFixture(store, input, transport);
      expect(result).toEqual({ state: 'ambiguous' });
      expect(JSON.stringify(result)).not.toContain('secret');
      expect(await runHostSupervisorFixture(new LocalCheckpointStore(dir), input, ok)).toEqual({ state: 'ambiguous' });
    }
    const badStore = new LocalCheckpointStore(join(dir, 'missing'));
    const spy = vi.fn(ok);
    expect(await runHostSupervisorFixture(badStore, { operationId: 'id', sleepSeconds: 1 }, spy)).toEqual({ state: 'ambiguous' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('returns ambiguous for an unresolved CLI and never retries the operation', async () => {
    const { dir, store } = await setup();
    let started!: () => void;
    const invoked = new Promise<void>(resolve => { started = resolve; });
    const transport = vi.fn<FixtureTransport>(() => { started(); return new Promise(() => {}); });
    vi.useFakeTimers();
    const input = { operationId: 'timeout', sleepSeconds: 1 };
    const pending = runHostSupervisorFixture(store, input, transport);
    await invoked;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toEqual({ state: 'ambiguous' });
    expect(await runHostSupervisorFixture(new LocalCheckpointStore(dir), input, transport)).toEqual({ state: 'ambiguous' });
    expect(transport).toHaveBeenCalledOnce();
  });
});
