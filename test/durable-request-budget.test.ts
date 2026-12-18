import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DurableProviderStop } from '../src/durable-provider-stop.js';
import { DurableRequestBudget } from '../src/durable-request-budget.js';

const faults = vi.hoisted(() => ({ fsyncCalls: 0, failFsyncAt: 0 }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, fsyncSync: (fd: number) => {
    faults.fsyncCalls++;
    if (faults.fsyncCalls === faults.failFsyncAt) throw new Error('sensitive filesystem detail');
    return fs.fsyncSync(fd);
  } };
});

const roots: string[] = [];
function fixture(): string { const root = mkdtempSync(join(tmpdir(), 'nightshield-budget-')); roots.push(root); return root; }
function state(root: string): string { return join(root, 'nightshield-request-budget', 'state'); }
function pending(root: string): string { return join(root, 'nightshield-request-budget', 'pending'); }
afterEach(() => { faults.fsyncCalls = 0; faults.failFsyncAt = 0; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('durable request budget', () => {
  it('persists consumption across reconstruction and stops at the fixed maximum', () => {
    const root = fixture();
    new DurableRequestBudget(root, 2).consume();
    expect(readFileSync(state(root), 'utf8')).toBe('{"max":2,"count":1}');
    new DurableRequestBudget(root, 2).consume();
    expect(readFileSync(state(root), 'utf8')).toBe('{"max":2,"count":2}');
    expect(() => new DurableRequestBudget(root, 2).consume()).toThrow('exhausted');
    expect(readFileSync(state(root), 'utf8')).toBe('{"max":2,"count":2}');
  });
  it.each([0, -1, 1.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid maximum %s', max => {
    expect(() => new DurableRequestBudget(fixture(), max)).toThrow('positive safe integer');
  });
  it('rejects a changed maximum without changing state', () => {
    const root = fixture(); new DurableRequestBudget(root, 3).consume();
    for (const max of [1, 2, 4]) expect(() => new DurableRequestBudget(root, max).consume()).toThrow('reconciliation');
    expect(readFileSync(state(root), 'utf8')).toBe('{"max":3,"count":1}');
  });
  it.each(['', '{}', '{"max":3,"count":0}', '{"max":3,"count":4}', '{"max":3,"count":1.5}', '{"max":3,"count":1,"extra":0}', ' '.repeat(129), 'not json'])('rejects corrupt state %j', text => {
    const root = fixture(); new DurableRequestBudget(root, 3).consume(); writeFileSync(state(root), text);
    expect(() => new DurableRequestBudget(root, 3).consume()).toThrow('reconciliation');
    expect(readFileSync(state(root), 'utf8')).toBe(text);
  });
  it('rejects missing state or an interrupted pending update instead of resetting', () => {
    const root = fixture(); new DurableRequestBudget(root, 3).consume();
    writeFileSync(pending(root), 'partial', { mode: 0o600 });
    expect(() => new DurableRequestBudget(root, 3).consume()).toThrow('reconciliation');
    rmSync(pending(root)); rmSync(state(root));
    expect(() => new DurableRequestBudget(root, 3).consume()).toThrow('reconciliation');
  });
  it('rejects symlinked and hardlinked state, and insecure state permissions', () => {
    const root = fixture(); new DurableRequestBudget(root, 3).consume();
    const original = join(root, 'original'); renameSync(state(root), original);
    symlinkSync(original, state(root));
    expect(() => new DurableRequestBudget(root, 3).consume()).toThrow('reconciliation');
    rmSync(state(root)); linkSync(original, state(root));
    expect(() => new DurableRequestBudget(root, 3).consume()).toThrow('reconciliation');
    rmSync(state(root)); renameSync(original, state(root)); chmodSync(state(root), 0o644);
    expect(() => new DurableRequestBudget(root, 3).consume()).toThrow('reconciliation');
  });
  it('rejects symlinked and nonprivate directories', () => {
    const root = fixture(); const target = join(root, 'target'); mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, join(root, 'nightshield-request-budget'));
    expect(() => new DurableRequestBudget(root, 2).consume()).toThrow('reconciliation');
    expect(() => new DurableRequestBudget(join(root, 'nightshield-request-budget'), 2)).toThrow();
    chmodSync(root, 0o755);
    expect(() => new DurableRequestBudget(root, 2)).toThrow('Private budget directory');
    expect(() => new DurableRequestBudget('relative', 2)).toThrow('Private budget directory');
  });
  it('retains the shared stop fence when exhaustion occurs before a fetch', async () => {
    const root = fixture(); const stop = new DurableProviderStop(root); const budget = new DurableRequestBudget(root, 1);
    const fetch = vi.fn().mockResolvedValue({ status: 200 });
    await stop.send(async () => { budget.consume(); return fetch(); });
    await expect(stop.send(async () => { budget.consume(); return fetch(); })).rejects.toThrow('reconciliation');
    await expect(new DurableProviderStop(root).send(fetch)).rejects.toThrow('reconciliation');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([2, 3, 4])('retains the fence and never fetches after budget fsync failure at step %i', async step => {
    const root = fixture(); const stop = new DurableProviderStop(root); const budget = new DurableRequestBudget(root, 2);
    const fetch = vi.fn().mockResolvedValue({ status: 200 });
    faults.fsyncCalls = 0; faults.failFsyncAt = step;
    await expect(stop.send(async () => { budget.consume(); return fetch(); })).rejects.toThrow('reconciliation');
    faults.failFsyncAt = 0;
    await expect(new DurableProviderStop(root).send(fetch)).rejects.toThrow('reconciliation');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('does not expose corrupted content in an error', () => {
    const root = fixture(); new DurableRequestBudget(root, 2).consume(); writeFileSync(state(root), 'secret-token');
    expect(() => new DurableRequestBudget(root, 2).consume()).not.toThrow('secret-token');
  });
});
