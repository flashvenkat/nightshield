import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import { RetainedWorkspace, TrustedRetainedImages, type RetainedWorkspaceTransport } from '../src/retained-workspace.js';

const imageIds = { keeper: `sha256:${'1'.repeat(64)}`, writer: `sha256:${'2'.repeat(64)}`, collector: `sha256:${'3'.repeat(64)}` };
const ids = { keeper: 'a'.repeat(64), writer: 'b'.repeat(64), collector: 'c'.repeat(64) };
const generation = 'd'.repeat(64);
const generation2 = 'e'.repeat(64);
const operationId = '9'.repeat(64);
const claim = `nightshield-retained-${operationId}.claimed`;
const volumeOptions = 'size=134217728,nr_inodes=8192,uid=65534,gid=65534,mode=0700,noexec,nosuid,nodev';
const images = () => TrustedRetainedImages.fromTrustedLocalIds(imageIds);
const roots: string[] = [];
const ok = (stdout: string | Buffer, daemonGeneration = generation) => ({ exitCode: 0, stdout: Buffer.from(stdout), daemonGeneration });
const frame = (bytes: Uint8Array) => {
  const header = Buffer.alloc(12); header.write('NSRWOUT1'); header.writeUInt32BE(bytes.length, 8);
  return Buffer.concat([header, bytes]);
};
type Role = 'keeper' | 'writer' | 'collector';
type Failure = 'throw' | 'timeout' | 'nonzero' | 'oversized' | 'generation';
type Journal = { version: number; operationId: string; names: Record<Role | 'volume', string>; images: typeof imageIds };

/** A deterministic daemon model: there is no Docker executable or socket. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'nightshield-retained-'));
  roots.push(root);
  const calls: string[] = [];
  const state = {
    failAt: '', failure: 'throw' as Failure, writerExit: 0, writerOom: false, collectorExit: 0, collectorOom: false,
    keeperRunning: false, writerRunning: false, collectorRunning: false,
    output: frame(Buffer.from([0, 255, 1, 128, 10])), input: Buffer.alloc(0),
    overrideState: {} as Partial<Record<Role, Record<string, unknown>>>, journal: undefined as Journal | undefined,
    invalidImage: false, invalidVolume: false,
  };
  const getJournal = (): Journal => {
    const path = join(root, 'nightshield-docker.fence', 'retained-workspace.json');
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    const journal = JSON.parse(readFileSync(path, 'utf8')) as Journal;
    expect(journal.version).toBe(1);
    expect(journal.operationId).toMatch(/^[a-f0-9]{64}$/);
    expect(lstatSync(join(root, `nightshield-retained-${journal.operationId}.claimed`)).isDirectory()).toBe(true);
    expect(journal.images).toEqual(imageIds);
    for (const role of ['volume', 'keeper', 'writer', 'collector'] as const) {
      expect(journal.names[role]).toMatch(new RegExp(`^nsrw-[0-9a-f]{32}-${role}$`));
    }
    state.journal = journal;
    return journal;
  };
  const fail = (event: string, stdout: string | Buffer) => {
    if (state.failAt !== event) return ok(stdout);
    if (state.failure === 'throw') throw new Error('secret transport diagnostic');
    if (state.failure === 'timeout') return { ...ok(stdout), timedOut: true };
    if (state.failure === 'nonzero') return { ...ok(stdout), exitCode: 1 };
    if (state.failure === 'oversized') return ok(Buffer.alloc(2 * 1024 * 1024));
    return ok(stdout, generation2);
  };
  const roleForId = (id: string): Role => {
    for (const role of ['keeper', 'writer', 'collector'] as const) if (ids[role] === id) return role;
    throw new Error('unknown id');
  };
  const inspectState = (role: Role) => {
    const running = state[`${role}Running`];
    const exitCode = role === 'writer' ? state.writerExit : role === 'collector' ? state.collectorExit : !running ? 143 : 0;
    return { id: ids[role], status: running ? 'running' : 'exited', running, paused: false, restarting: false,
      dead: false, pid: running ? 100 + ['keeper', 'writer', 'collector'].indexOf(role) : 0,
      exitCode, oom: role === 'writer' ? state.writerOom : role === 'collector' && state.collectorOom, error: '', startedAt: '2026-02-01T00:00:00.123456789Z',
      restartCount: 0, ...state.overrideState[role] };
  };
  const invoke = vi.fn<RetainedWorkspaceTransport['invoke']>(async (args, bounds) => {
    const journal = getJournal();
    expect(bounds.timeoutMs).toBeGreaterThan(0);
    expect(bounds.timeoutMs).toBeLessThanOrEqual(120_000);
    let event: string;
    let output: string | Buffer;
    if (args[0] === 'image') {
      const role = (Object.keys(imageIds) as Role[]).find(key => imageIds[key] === args.at(-1));
      if (!role) throw new Error('unknown image');
      event = `image:${role}`;
      output = JSON.stringify({ id: imageIds[role], env: state.invalidImage ? ['SECRET=x'] : null, volumes: null });
    } else if (args[0] === 'volume' && args[1] === 'create') {
      event = 'volume:create'; output = journal.names.volume;
    } else if (args[0] === 'volume' && args[1] === 'inspect') {
      event = 'volume:inspect';
      output = JSON.stringify({ name: journal.names.volume, driver: 'local',
        options: { type: 'tmpfs', device: 'tmpfs', o: state.invalidVolume ? 'size=1m' : volumeOptions },
        labels: { 'nightshield.retained-run': journal.names.volume.split('-')[1] } });
    } else if (args[0] === 'volume' && args[1] === 'rm') {
      event = 'volume:rm'; output = journal.names.volume;
    } else if (args[0] === 'create') {
      const name = args[args.indexOf('--name') + 1];
      const role = (['keeper', 'writer', 'collector'] as const).find(key => journal.names[key] === name);
      if (!role) throw new Error('unknown container');
      event = `create:${role}`; output = ids[role];
    } else if (args[0] === 'start' && args[1] === '--attach') {
      event = 'start:collector'; state.collectorRunning = true; output = state.output;
    } else if (args[0] === 'start') {
      event = 'start:keeper'; state.keeperRunning = true; output = ids.keeper;
    } else if (args[0] === 'wait') {
      const role = roleForId(args[1]); event = `wait:${role}`;
      state[`${role}Running`] = false;
      output = `${role === 'writer' ? state.writerExit : role === 'keeper' ? 143 : state.collectorExit}\n`;
    } else if (args[0] === 'inspect') {
      const role = roleForId(args.at(-1)!); event = `inspect:${role}`; output = JSON.stringify(inspectState(role));
    } else if (args[0] === 'stop') {
      event = 'stop:keeper'; state.keeperRunning = false; output = ids.keeper;
    } else if (args[0] === 'rm') {
      const role = roleForId(args[1]); event = `rm:${role}`; output = ids[role];
    } else throw new Error('unexpected command');
    calls.push(event);
    return fail(event, output);
  });
  const startWriter = vi.fn<RetainedWorkspaceTransport['startWriter']>(async (id, input, bounds) => {
    getJournal(); calls.push('start:writer');
    expect(id).toBe(ids.writer); expect(bounds.maxOutputBytes).toBe(0);
    state.writerRunning = true; state.input = Buffer.from(input);
    if (state.failAt === 'start:writer' && state.failure !== 'generation') throw new Error('ambiguous start');
    return { accepted: true, daemonGeneration: state.failAt === 'start:writer' ? generation2 : generation };
  });
  const confirmStopped = vi.fn<RetainedWorkspaceTransport['confirmStopped']>(async (id, role, bounds) => {
    getJournal(); calls.push(`confirm:${role}`);
    expect(id).toBe(ids[role]); expect(bounds.maxOutputBytes).toBe(0);
    expect(state[`${role}Running`]).toBe(false);
    if (state.failAt === `confirm:${role}` && state.failure !== 'generation') throw new Error('not confirmed');
    return { confirmed: true, daemonGeneration: state.failAt === `confirm:${role}` ? generation2 : generation };
  });
  const transport: RetainedWorkspaceTransport = { invoke, startWriter, confirmStopped };
  const worker = (overrides: Partial<ConstructorParameters<typeof RetainedWorkspace>[0]> = {}) =>
    new RetainedWorkspace({ fenceDirectory: root, operationId, images: images(), transport, ...overrides });
  return { root, state, calls, invoke, startWriter, confirmStopped, transport, worker };
}

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe('retained workspace with a trusted mock transport only', () => {
  it('journals before any daemon call, waits and attests before reading, and removes in dependency order', async () => {
    const f = fixture();
    const input = Buffer.from([1, 2, 3, 255]);
    const output = await f.worker().run(input, 30_000);
    expect(output.status).toBe('completed');
    if (output.status !== 'completed') throw new Error('unexpected status');
    expect(output.untrustedOutput.equals(Buffer.from([0, 255, 1, 128, 10]))).toBe(true);
    f.state.output.fill(0);
    expect(output.untrustedOutput.equals(Buffer.from([0, 255, 1, 128, 10]))).toBe(true);
    expect(f.state.input.subarray(0, 8).equals(Buffer.from('NSRWIN01'))).toBe(true);
    expect(f.state.input.readUInt32BE(8)).toBe(input.length);
    expect(f.state.input.subarray(12).equals(input)).toBe(true);
    expect(f.calls).toEqual([
      'image:keeper', 'image:writer', 'image:collector', 'volume:create', 'volume:inspect',
      'create:keeper', 'start:keeper', 'inspect:keeper', 'create:writer', 'start:writer',
      'wait:writer', 'inspect:writer', 'confirm:writer', 'inspect:keeper',
      'create:collector', 'start:collector', 'wait:collector', 'inspect:collector', 'confirm:collector', 'inspect:keeper',
      'rm:collector', 'rm:writer', 'inspect:keeper', 'stop:keeper', 'wait:keeper', 'inspect:keeper', 'confirm:keeper', 'rm:keeper', 'volume:rm',
    ]);
    expect(readdirSync(f.root)).toEqual([claim]);

    const volume = f.invoke.mock.calls.find(([args]) => args[0] === 'volume' && args[1] === 'create')![0];
    expect(volume).toContain('--driver');
    expect(volume).toContain('local');
    expect(volume).toContain('type=tmpfs');
    expect(volume).toContain('device=tmpfs');
    expect(volume).toContain(`o=${volumeOptions}`);
    const creates = f.invoke.mock.calls.filter(([args]) => args[0] === 'create').map(([args]) => args);
    expect(creates).toHaveLength(3);
    const journal = f.state.journal!;
    for (const [index, role] of (['keeper', 'writer', 'collector'] as const).entries()) {
      const args = creates[index];
      for (const flag of ['--pull=never', '--network=none', '--ipc=private', '--pid=', '--uts=', '--cgroupns=private',
        '--user=65534:65534', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=64',
        '--memory=512m', '--memory-swap=512m', '--cpus=1', '--shm-size=4m', '--log-driver=none', '--no-healthcheck', '--restart=no', '--runtime=runc']) expect(args).toContain(flag);
      expect(args.filter(arg => arg === '--mount')).toHaveLength(1);
      expect(args[args.indexOf('--mount') + 1]).toBe(`type=volume,src=${journal.names.volume},dst=/work,volume-nocopy${role === 'writer' ? '' : ',readonly'}`);
      expect(args.slice(args.indexOf('--entrypoint'))).toEqual(['--entrypoint', '/usr/bin/env', imageIds[role], '-i', `/opt/nightshield/retained-${role}-v1`]);
      expect(args.includes('--interactive')).toBe(role === 'writer');
      expect(args).not.toContain('--privileged');
      expect(args).not.toContain('--env');
      expect(args.join(' ')).not.toMatch(/docker\.sock|type=bind|credential/i);
    }
    const collectorStart = f.invoke.mock.calls.find(([args]) => args[0] === 'start' && args[1] === '--attach')!;
    expect(collectorStart[1].maxOutputBytes).toBe(1024 * 1024 + 12);
    expect(f.invoke.mock.calls.every(([, bounds]) => bounds.timeoutMs > 0 && bounds.maxOutputBytes <= 1024 * 1024 + 12)).toBe(true);
  });

  it('copies input before the first await and returns independent bounded binary output', async () => {
    const f = fixture();
    const input = Buffer.from('original');
    const original = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (args, bounds) => { if (args[0] === 'image') input.fill(0); return original(args, bounds); });
    f.state.output = frame(Buffer.alloc(1024 * 1024, 255));
    const result = await f.worker().run(input, 30_000);
    expect(f.state.input.subarray(12).toString()).toBe('original');
    expect(result.status).toBe('completed');
    if (result.status === 'completed') expect(result.untrustedOutput.equals(Buffer.alloc(1024 * 1024, 255))).toBe(true);
  });

  it.each([{ code: 7, oom: false }, { code: 0, oom: true }])('does not collect a confirmed failed writer: $code $oom', async ({ code, oom }) => {
    const f = fixture(); f.state.writerExit = code; f.state.writerOom = oom;
    await expect(f.worker().run(Buffer.from('input'), 30_000)).resolves.toEqual({ status: 'writer-failed', exitCode: code, oom });
    expect(f.calls).not.toContain('create:collector');
    expect(f.calls).not.toContain('start:collector');
    expect(f.calls.slice(-8)).toEqual(['rm:writer', 'inspect:keeper', 'stop:keeper', 'wait:keeper', 'inspect:keeper', 'confirm:keeper', 'rm:keeper', 'volume:rm']);
    expect(readdirSync(f.root)).toEqual([claim]);
  });

  it('prevents another runner from reaching the daemon during an active run', async () => {
    const f = fixture();
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const original = f.startWriter.getMockImplementation()!;
    f.startWriter.mockImplementation(async (id, bytes, bounds) => { enter(); await blocked; return original(id, bytes, bounds); });
    const first = f.worker().run(Buffer.from('one'), 30_000);
    await entered;
    const callCount = f.calls.length;
    try {
      await expect(f.worker({ operationId: '8'.repeat(64) }).run(Buffer.from('two'), 30_000)).rejects.toThrow('reconciliation');
      expect(f.calls).toHaveLength(callCount);
    } finally { release(); }
    await expect(first).resolves.toHaveProperty('status', 'completed');
  });

  it('keeps a durable claim after clean success, blocking same-operation replay but allowing a distinct operation', async () => {
    const f = fixture();
    await f.worker().run(Buffer.from('first'), 30_000);
    const firstNames = { ...f.state.journal!.names };
    const count = f.calls.length;
    await expect(f.worker().run(Buffer.from('same operation'), 30_000)).rejects.toThrow('reconciliation');
    expect(f.calls).toHaveLength(count);
    expect(readdirSync(f.root)).toEqual([claim]);
    const next = '8'.repeat(64);
    await expect(f.worker({ operationId: next }).run(Buffer.from('different operation'), 30_000)).resolves.toHaveProperty('status', 'completed');
    expect(f.state.journal!.names.volume).not.toBe(firstNames.volume);
    expect(new Set(readdirSync(f.root))).toEqual(new Set([claim, `nightshield-retained-${next}.claimed`]));
  });

  it.each([
    'volume:create', 'volume:inspect', 'create:keeper', 'start:keeper', 'inspect:keeper', 'create:writer', 'start:writer',
    'wait:writer', 'inspect:writer', 'confirm:writer', 'create:collector', 'start:collector', 'wait:collector',
    'inspect:collector', 'confirm:collector', 'rm:collector', 'rm:writer', 'stop:keeper', 'wait:keeper', 'confirm:keeper', 'rm:keeper', 'volume:rm',
  ])('retains the journal and stops without retry or cleanup after an ambiguous %s', async stage => {
    const f = fixture(); f.state.failAt = stage;
    await expect(f.worker().run(Buffer.from('input'), 30_000)).rejects.toThrow('reconciliation required');
    expect(f.calls.at(-1)).toBe(stage);
    expect(readdirSync(join(f.root, 'nightshield-docker.fence'))).toEqual(['retained-workspace.json']);
    const journal = JSON.parse(readFileSync(join(f.root, 'nightshield-docker.fence', 'retained-workspace.json'), 'utf8')) as Journal;
    expect(journal.names).toEqual(f.state.journal!.names);
    const before = f.calls.length;
    await expect(f.worker().run(Buffer.from('retry'), 30_000)).rejects.toThrow('reconciliation');
    expect(f.calls).toHaveLength(before);
  });

  it.each(['timeout', 'nonzero', 'oversized', 'throw'] as const)('treats %s as ambiguous, retaining the fence and withholding output', async failure => {
    const f = fixture(); f.state.failAt = 'start:collector'; f.state.failure = failure;
    await expect(f.worker().run(Buffer.from('input'), 30_000)).rejects.toThrow('reconciliation');
    expect(f.calls.at(-1)).toBe('start:collector');
    expect(f.calls).not.toContain('rm:collector');
    expect(readdirSync(f.root)).toEqual(['nightshield-docker.fence', claim]);
  });

  it.each(['start:writer', 'wait:writer', 'confirm:writer', 'start:collector', 'confirm:collector', 'stop:keeper', 'rm:keeper', 'volume:rm'])
    ('retains the fence and stops when daemon continuity changes at %s', async stage => {
      const f = fixture(); f.state.failAt = stage; f.state.failure = 'generation';
      await expect(f.worker().run(Buffer.from('input'), 30_000)).rejects.toThrow('reconciliation');
      expect(f.calls.at(-1)).toBe(stage);
      expect(readdirSync(f.root)).toEqual(['nightshield-docker.fence', claim]);
    });

  it.each([
    { status: 'running' }, { running: true }, { pid: 1 }, { exitCode: 2 }, { paused: true },
    { restarting: true }, { dead: true }, { restartCount: 1 }, { error: 'untrusted failure' },
    { startedAt: '0001-01-01T00:00:00Z' }, { id: 'f'.repeat(64) },
  ])('does not collect unless the writer inspection is authoritatively terminated: %j', async override => {
    const f = fixture(); f.state.overrideState.writer = override;
    await expect(f.worker().run(Buffer.from('input'), 30_000)).rejects.toThrow('reconciliation');
    expect(f.calls).toContain('wait:writer');
    expect(f.calls).not.toContain('confirm:writer');
    expect(f.calls).not.toContain('create:collector');
    expect(readdirSync(f.root)).toEqual(['nightshield-docker.fence', claim]);
  });

  it('does not collect even after wait and inspect if complete namespace quiescence is not confirmed', async () => {
    const f = fixture();
    f.confirmStopped.mockImplementation(async (_id, role) => {
      f.calls.push(`confirm:${role}`);
      return { confirmed: false as true, daemonGeneration: generation };
    });
    await expect(f.worker().run(Buffer.from('input'), 30_000)).rejects.toThrow('reconciliation');
    expect(f.calls.slice(-3)).toEqual(['wait:writer', 'inspect:writer', 'confirm:writer']);
    expect(f.calls).not.toContain('create:collector');
  });

  it.each([{ status: 'running' }, { running: true }, { pid: 5 }, { restartCount: 1 }])
    ('does not return collector output without authoritative collector exit: %j', async override => {
      const f = fixture(); f.state.overrideState.collector = override;
      await expect(f.worker().run(Buffer.from('input'), 30_000)).rejects.toThrow('reconciliation');
      expect(f.calls).toContain('wait:collector');
      expect(f.calls).not.toContain('confirm:collector');
      expect(f.calls).not.toContain('rm:collector');
      expect(readdirSync(f.root)).toEqual(['nightshield-docker.fence', claim]);
    });

  it.each([{ code: 2, oom: false }, { code: 0, oom: true }])('withholds output from a failed collector: $code $oom', async ({ code, oom }) => {
    const f = fixture(); f.state.collectorExit = code; f.state.collectorOom = oom;
    await expect(f.worker().run(Buffer.from('input'), 30_000)).rejects.toThrow('reconciliation');
    expect(f.calls).toContain('confirm:collector');
    expect(f.calls).not.toContain('rm:collector');
    expect(readdirSync(f.root)).toEqual(['nightshield-docker.fence', claim]);
  });

  it('detects a keeper restart before any collector is created', async () => {
    const f = fixture();
    const original = f.confirmStopped.getMockImplementation()!;
    f.confirmStopped.mockImplementation(async (id, role, bounds) => {
      const result = await original(id, role, bounds);
      if (role === 'writer') f.state.overrideState.keeper = { startedAt: '2026-02-01T00:00:01Z' };
      return result;
    });
    await expect(f.worker().run(Buffer.from('input'), 30_000)).rejects.toThrow('reconciliation');
    expect(f.calls.at(-1)).toBe('inspect:keeper');
    expect(f.calls).not.toContain('create:collector');
  });

  it.each([
    Buffer.alloc(0), Buffer.from('NSRWOUT1'), Buffer.concat([frame(Buffer.from('a')), Buffer.from('x')]),
    Buffer.concat([Buffer.from([0xce]), frame(Buffer.from('a')).subarray(1)]), Buffer.alloc(1024 * 1024 + 13),
  ])('withholds malformed or oversized collector bytes and keeps the fence', async output => {
    const f = fixture(); f.state.output = output;
    await expect(f.worker().run(Buffer.from('input'), 30_000)).rejects.toThrow('reconciliation');
    expect(f.calls).not.toContain('rm:collector');
    expect(readdirSync(f.root)).toEqual(['nightshield-docker.fence', claim]);
  });

  it.each(['image', 'volume'] as const)('rejects an unsafe %s inspection before container creation', async kind => {
    const f = fixture(); f.state.invalidImage = kind === 'image'; f.state.invalidVolume = kind === 'volume';
    await expect(f.worker().run(Buffer.from('input'), 30_000)).rejects.toThrow('reconciliation');
    expect(f.calls).not.toContain('create:keeper');
    expect(readdirSync(f.root)).toEqual(['nightshield-docker.fence', claim]);
  });

  it('validates trust, bounds and private real fence directories before daemon contact', async () => {
    const f = fixture();
    expect(() => TrustedRetainedImages.fromTrustedLocalIds({ ...imageIds, keeper: 'ubuntu:latest' })).toThrow('immutable');
    expect(() => f.worker({ images: imageIds as unknown as TrustedRetainedImages })).toThrow('authorization');
    expect(() => f.worker({ transport: undefined })).toThrow('transport');
    for (const id of ['', 'operation', 'F'.repeat(64), '0'.repeat(63)]) expect(() => f.worker({ operationId: id })).toThrow('authorization');
    for (const timeout of [0, -1, 1.1, 120_001, NaN, Infinity]) await expect(f.worker().run(Buffer.from('x'), timeout)).rejects.toThrow('timeout');
    await expect(f.worker().run(Buffer.alloc(0), 1000)).rejects.toThrow('input size');
    await expect(f.worker().run(Buffer.alloc(80 * 1024 * 1024 + 1), 1000)).rejects.toThrow('input size');
    chmodSync(f.root, 0o755);
    await expect(f.worker().run(Buffer.from('x'), 1000)).rejects.toThrow('Private');
    chmodSync(f.root, 0o700);
    const alias = join(f.root, 'alias'); symlinkSync(f.root, alias);
    await expect(f.worker({ fenceDirectory: alias }).run(Buffer.from('x'), 1000)).rejects.toThrow('Private');
    expect(f.calls).toEqual([]);
  });

  it.each(['volume', 'writer'] as const)('keeps the journal and never replays effects after SIGKILL during ambiguous %s start', async stage => {
    const root = mkdtempSync(join(tmpdir(), 'nightshield-retained-kill-')); roots.push(root);
    const source = readFileSync(new URL('../src/retained-workspace.ts', import.meta.url), 'utf8');
    const compiled = transpileModule(source, { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } }).outputText;
    writeFileSync(join(root, 'workspace.mjs'), compiled);
    writeFileSync(join(root, 'child.mjs'), `
      import { RetainedWorkspace, TrustedRetainedImages } from './workspace.mjs';
      import { readFileSync } from 'node:fs';
      import { join } from 'node:path';
      const images = TrustedRetainedImages.fromTrustedLocalIds(${JSON.stringify(imageIds)});
      const generation = '${generation}', root = process.argv[2], stage = process.argv[3];
      const ids = ${JSON.stringify(ids)};
      const ok = value => ({exitCode: 0, stdout: Buffer.from(value), daemonGeneration: generation});
      const hang = async () => { process.stdout.write('effect-pending'); setInterval(() => {}, 1000); await new Promise(() => {}); };
      const transport = {
        async invoke(args) {
          const names = JSON.parse(readFileSync(join(root, 'nightshield-docker.fence', 'retained-workspace.json'))).names;
          if (args[0] === 'image') return ok(JSON.stringify({id: args.at(-1), env: null, volumes: null}));
          if (args[0] === 'volume' && args[1] === 'create') { if (stage === 'volume') await hang(); return ok(names.volume); }
          if (args[0] === 'volume' && args[1] === 'inspect') return ok(JSON.stringify({name:names.volume, driver:'local',
            options:{type:'tmpfs',device:'tmpfs',o:'${volumeOptions}'}, labels:{'nightshield.retained-run': names.volume.split('-')[1]}}));
          if (args[0] === 'create') return ok(args[args.indexOf('--name') + 1] === names.keeper ? ids.keeper : ids.writer);
          if (args[0] === 'start') return ok(ids.keeper);
          if (args[0] === 'inspect') return ok(JSON.stringify({id:ids.keeper,status:'running',running:true,paused:false,restarting:false,
            dead:false,pid:100,exitCode:0,oom:false,error:'',startedAt:'2026-02-01T00:00:00Z',restartCount:0}));
          throw new Error('unexpected');
        },
        async startWriter() { await hang(); throw new Error('unexpected'); },
        async confirmStopped() { throw new Error('unexpected'); },
      };
      await new RetainedWorkspace({fenceDirectory: process.argv[2], operationId: '${operationId}', images, transport}).run(Buffer.from('input'), 120000);
    `);
    const child = spawn(process.execPath, [join(root, 'child.mjs'), root, stage], { stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = once(child, 'exit');
    try {
      const ready = once(child.stdout, 'data');
      const timeout = new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('child not ready')), 5000); timer.unref(); });
      await Promise.race([ready, timeout]);
      child.kill('SIGKILL');
      const [, signal] = await exited;
      expect(signal).toBe('SIGKILL');
      const journal = JSON.parse(readFileSync(join(root, 'nightshield-docker.fence', 'retained-workspace.json'), 'utf8')) as Journal;
      expect(journal.names.volume).toMatch(/^nsrw-[0-9a-f]{32}-volume$/);
      const invoke = vi.fn<RetainedWorkspaceTransport['invoke']>();
      const startWriter = vi.fn<RetainedWorkspaceTransport['startWriter']>();
      const confirmStopped = vi.fn<RetainedWorkspaceTransport['confirmStopped']>();
      const resumed = new RetainedWorkspace({ fenceDirectory: root, operationId, images: images(), transport: { invoke, startWriter, confirmStopped } });
      await expect(resumed.run(Buffer.from('retry'), 30_000)).rejects.toThrow('reconciliation');
      expect(invoke).not.toHaveBeenCalled(); expect(startWriter).not.toHaveBeenCalled(); expect(confirmStopped).not.toHaveBeenCalled();
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
  }, 10_000);
});
