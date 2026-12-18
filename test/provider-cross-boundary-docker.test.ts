import { describe, expect, it, vi } from 'vitest';
import { runCrossBoundaryContainer } from './support/provider-cross-boundary-docker.js';

const bridge = Uint8Array.from([0, 255, 10, 13, 39]);
const client = Uint8Array.from([128, 0, 36, 10]);
const base = { name: 'ipc-test', image: 'sha256:local', socket: '/tmp/private/relay.sock', uid: 1001, gid: 1002, bridge, client };
const create = ['create', '--name', base.name, '--pull', 'never', '--network', 'none',
  '--user', '1001:1002', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
  '--pids-limit', '64', '--memory', '256m', '--memory-swap', '256m', '--cpus', '1', '--log-driver', 'none',
  '--mount', 'type=bind,src=/tmp/private/relay.sock,dst=/relay.sock,readonly',
  '--tmpfs', '/work:rw,noexec,nosuid,nodev,size=16m,uid=1001,gid=1002,mode=700',
  '--entrypoint', '/bin/sleep', base.image, '120'];
const operations: readonly (readonly string[])[] = [
  create,
  ['start', base.name],
  ['exec', '-i', base.name, 'sh', '-c', 'cat > /work/provider-bridge.ts'],
  ['exec', '-i', base.name, 'sh', '-c', 'cat > /work/client.mjs'],
  ['exec', base.name, 'node', '--experimental-strip-types', '/work/client.mjs'],
];
const cleanup = ['rm', '--force', base.name];

describe('cross-boundary Docker helper', () => {
  it('uses isolated container options, transfers exact bytes on stdin and returns output', async () => {
    const invoke = vi.fn(async (args: readonly string[], _input?: Uint8Array) => args[0] === 'exec' && args[2] === 'node' ? 'result\n' : '');
    await expect(runCrossBoundaryContainer({ ...base, invoke })).resolves.toBe('result\n');
    expect(invoke.mock.calls).toEqual([
      [operations[0]], [operations[1]], [operations[2], bridge], [operations[3], client], [operations[4]], [cleanup],
    ]);
  });

  it.each(['create', 'start', 'bridge transfer', 'client transfer', 'client exec'])('cleans up after %s failure', async (_stage) => {
    const index = ['create', 'start', 'bridge transfer', 'client transfer', 'client exec'].indexOf(_stage);
    const failure = new Error(`${_stage} failed`);
    const invoke = vi.fn(async (_args: readonly string[], _input?: Uint8Array) => {
      if (invoke.mock.calls.length - 1 === index) throw failure;
      return '';
    });
    await expect(runCrossBoundaryContainer({ ...base, invoke })).rejects.toBe(failure);
    expect(invoke.mock.calls.map(([args]) => args)).toEqual([...operations.slice(0, index + 1), cleanup]);
  });

  it('surfaces cleanup failure after successful execution', async () => {
    const failure = new Error('cleanup failed');
    const invoke = vi.fn(async (args: readonly string[]) => { if (args[0] === 'rm') throw failure; return ''; });
    await expect(runCrossBoundaryContainer({ ...base, invoke })).rejects.toBe(failure);
  });

  it('preserves both operation and cleanup failures', async () => {
    const operation = new Error('create failed');
    const cleanupFailure = new Error('cleanup failed');
    const invoke = vi.fn(async (args: readonly string[]) => { throw args[0] === 'rm' ? cleanupFailure : operation; });
    try {
      await runCrossBoundaryContainer({ ...base, invoke });
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toEqual([operation, cleanupFailure]);
    }
  });

  it.each([{ uid: 0 }, { gid: 0 }, { uid: 1.5 }, { socket: '/tmp/a,readonly' }])('rejects unsafe options %o before invoking Docker', async (override) => {
    const invoke = vi.fn(async () => '');
    await expect(runCrossBoundaryContainer({ ...base, ...override, invoke })).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });
});
