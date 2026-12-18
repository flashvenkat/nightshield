import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_CGROUP_EVENTS_LENGTH } from '../src/cgroup-events.js';
import { terminateCgroup, type CgroupTerminationTransport } from '../src/cgroup-termination.js';

const options = { timeoutMs: 100, pollIntervalMs: 10, maxReads: 3 };
const empty = { state: 'empty observed' };
const ambiguous = { state: 'ambiguous' };

function transport(snapshots: string[] = ['populated 0\n']) {
  return {
    kill: vi.fn(async (_signal: AbortSignal) => {}),
    readEvents: vi.fn(async (_maxBytes: number, _signal: AbortSignal) => snapshots.shift() ?? 'populated 1\n'),
  } satisfies CgroupTerminationTransport;
}

afterEach(() => vi.useRealTimers());

describe('unintegrated cgroup termination primitive', () => {
  it('kills once then observes empty with a bounded read and aborts the signal on completion', async () => {
    const t = transport();
    expect(await terminateCgroup(t, options)).toEqual(empty);
    expect(t.kill).toHaveBeenCalledTimes(1);
    expect(t.readEvents).toHaveBeenCalledTimes(1);
    const [limit, signal] = t.readEvents.mock.calls[0];
    expect(limit).toBe(MAX_CGROUP_EVENTS_LENGTH);
    expect(signal).toBe(t.kill.mock.calls[0][0]);
    expect(signal.aborted).toBe(true);
  });

  it('polls populated events with bounded reads and no second kill', async () => {
    vi.useFakeTimers();
    const t = transport(['populated 1\n', 'populated 1\n', 'populated 0\n']);
    const result = terminateCgroup(t, { ...options, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(20);
    expect(await result).toEqual(empty);
    expect(t.kill).toHaveBeenCalledTimes(1);
    expect(t.readEvents).toHaveBeenCalledTimes(3);
  });

  it('stops after the maximum reads even with a stalled clock', async () => {
    vi.useFakeTimers();
    const t = transport([]);
    const result = terminateCgroup(t, { ...options, now: () => 0 });
    await vi.advanceTimersByTimeAsync(20);
    expect(await result).toEqual(ambiguous);
    expect(t.kill).toHaveBeenCalledTimes(1);
    expect(t.readEvents).toHaveBeenCalledTimes(3);
  });

  it.each(['', 'frozen 0\n', 'populated 0\npopulated 1\n', 'populated 2\n', 'populated 0\n' + 'x'.repeat(MAX_CGROUP_EVENTS_LENGTH)])(
    'fails closed on malformed events', async text => {
      const t = transport([text]);
      expect(await terminateCgroup(t, options)).toEqual(ambiguous);
      expect(t.kill).toHaveBeenCalledTimes(1);
      expect(t.readEvents).toHaveBeenCalledTimes(1);
    },
  );

  it('does not retry a failed kill or read', async () => {
    const t = transport();
    t.kill.mockRejectedValueOnce(new Error('kill failed'));
    expect(await terminateCgroup(t, options)).toEqual(ambiguous);
    expect(t.kill).toHaveBeenCalledTimes(1);
    expect(t.readEvents).not.toHaveBeenCalled();
    const u = transport();
    u.readEvents.mockRejectedValueOnce(new Error('read failed'));
    expect(await terminateCgroup(u, options)).toEqual(ambiguous);
    expect(u.kill).toHaveBeenCalledTimes(1);
    expect(u.readEvents).toHaveBeenCalledTimes(1);
  });

  it.each(['kill', 'readEvents'] as const)('times out and aborts a pending %s without another kill', async operation => {
    vi.useFakeTimers();
    const t = transport();
    t[operation].mockImplementationOnce(() => new Promise<never>(() => {}));
    const result = terminateCgroup(t, { ...options, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toEqual(ambiguous);
    expect(t.kill).toHaveBeenCalledTimes(1);
    expect(t.kill.mock.calls[0][0].aborted).toBe(true);
    expect(t.readEvents.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('does not start a read if kill completes after timeout', async () => {
    vi.useFakeTimers();
    const t = transport();
    let finish!: () => void;
    t.kill.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const result = terminateCgroup(t, { ...options, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toEqual(ambiguous);
    finish();
    await Promise.resolve();
    expect(t.kill).toHaveBeenCalledTimes(1);
    expect(t.readEvents).not.toHaveBeenCalled();
  });

  it('rejects an empty observation at or after the deadline', async () => {
    const t = transport();
    const readings = [0, 0, 0, 100];
    expect(await terminateCgroup(t, { ...options, now: () => readings.shift() ?? 100 })).toEqual(ambiguous);
    expect(t.kill).toHaveBeenCalledTimes(1);
  });

  it.each([NaN, Infinity, -1])('fails closed on anomalous clock value %s', async value => {
    const t = transport();
    const readings = [0, 0, value];
    expect(await terminateCgroup(t, { ...options, now: () => readings.shift() ?? value })).toEqual(ambiguous);
    expect(t.kill).toHaveBeenCalledTimes(1);
    expect(t.readEvents).not.toHaveBeenCalled();
  });

  it('fails closed when the clock throws', async () => {
    const t = transport();
    expect(await terminateCgroup(t, { ...options, now: () => { throw new Error('clock'); } })).toEqual(ambiguous);
    expect(t.kill).not.toHaveBeenCalled();
  });

  it.each([
    { timeoutMs: 0 }, { timeoutMs: Infinity }, { timeoutMs: 2_147_483_648 },
    { pollIntervalMs: 0 }, { pollIntervalMs: 1.5 }, { maxReads: 0 }, { maxReads: NaN },
  ])('rejects invalid options before kill: %j', async invalid => {
    const t = transport();
    await expect(terminateCgroup(t, { ...options, ...invalid })).rejects.toThrow(RangeError);
    expect(t.kill).not.toHaveBeenCalled();
  });
});
