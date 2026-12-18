import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeSync, constants, linkSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { collectRetainedCandidate, collectRetainedCandidateFrame } from '../src/retained-collector.js';
import { Snapshot } from '../src/snapshot.js';
import { handoffWorkerCandidate } from '../src/worker-candidate.js';

const hooks = vi.hoisted(() => ({ afterRead: undefined as undefined | (() => void) }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, readSync: (...args: Parameters<typeof fs.readSync>) => {
    const count = fs.readSync(...args);
    const hook = hooks.afterRead; hooks.afterRead = undefined; hook?.();
    return count;
  } };
});

describe.skipIf(process.platform !== 'linux' || typeof process.getuid !== 'function')('retained collector', () => {
  let root: string, fd: number;
  const uid = process.getuid?.() ?? -1;
  const collect = (path = 'src/main.ts') => collectRetainedCandidate(fd, path, uid);
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'retained-test-'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/main.ts'), 'hello');
    fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
  });
  afterEach(() => { hooks.afterRead = undefined; closeSync(fd); rmSync(root, { recursive: true, force: true }); });

  it('returns independent bytes and exact Docker output frame, leaving the root fd open', () => {
    const candidate = collect(); candidate.fill(0);
    expect(collect().toString()).toBe('hello');
    expect(collectRetainedCandidateFrame(fd, 'src/main.ts', uid)).toEqual(Buffer.concat([Buffer.from('NSEOUT01'), Buffer.from([0, 0, 0, 5]), Buffer.from('hello')]));
  });
  it.each(['src/../main.ts', 'src//main.ts', 'src/./main.ts', 'src/main.ts\n', '/src/main.ts', 'src/main.js', 'src/é.ts', `src/${'x'.repeat(100)}.ts`])('rejects unsafe path %j', path => {
    expect(() => collect(path)).toThrow('Retained candidate collection failed');
  });
  it('hands collected bytes to an authenticated snapshot without changing other files', () => {
    const base = Snapshot.fromUntrustedFiles([
      { path: 'src/main.ts', executable: false, content: Buffer.from('original') },
      { path: 'test/main.test.ts', executable: false, content: Buffer.from('independent test') },
    ]);
    const candidate = collect();
    const result = handoffWorkerCandidate(base, base.digest, 'src/main.ts', candidate);
    candidate.fill(0);
    expect(result.files().map(file => [file.path, Buffer.from(file.content).toString()])).toEqual([
      ['src/main.ts', 'hello'], ['test/main.test.ts', 'independent test'],
    ]);
    expect(Buffer.from(base.files()[0].content).toString()).toBe('original');
    expect(() => handoffWorkerCandidate(base, '0'.repeat(64), 'src/main.ts', collect())).toThrow('mismatch');
    writeFileSync(join(root, 'src/main.ts'), Buffer.from([0xff]));
    expect(() => handoffWorkerCandidate(base, base.digest, 'src/main.ts', collect())).toThrow('UTF-8');
  });
  it('rejects wrong owner and invalid fd with sanitized errors', () => {
    expect(() => collectRetainedCandidate(fd, 'src/main.ts', uid + 1)).toThrow(/^Retained candidate collection failed$/);
    expect(() => collectRetainedCandidate(-1, 'src/main.ts', uid)).toThrow(/^Retained candidate collection failed$/);
  });
  it('rejects leaf and parent symlinks and hardlinks', () => {
    rmSync(join(root, 'src/main.ts'));
    symlinkSync('/etc/passwd', join(root, 'src/main.ts'));
    expect(() => collect()).toThrow();
    rmSync(join(root, 'src/main.ts'));
    writeFileSync(join(root, 'other'), 'outside');
    linkSync(join(root, 'other'), join(root, 'src/main.ts'));
    expect(() => collect()).toThrow();
    rmSync(join(root, 'src'), { recursive: true });
    symlinkSync(root, join(root, 'src'));
    expect(() => collect()).toThrow();
  });
  it('rejects a Unix socket without opening it', async () => {
    rmSync(join(root, 'src/main.ts'));
    const server = createServer();
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(join(root, 'src/main.ts'), resolve); });
    try { expect(() => collect()).toThrow(); }
    finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  });
  it('allows the limit and empty file, rejects oversized content', () => {
    writeFileSync(join(root, 'src/main.ts'), Buffer.alloc(1024 * 1024));
    expect(collect()).toHaveLength(1024 * 1024);
    writeFileSync(join(root, 'src/main.ts'), Buffer.alloc(1024 * 1024 + 1));
    expect(() => collect()).toThrow();
    writeFileSync(join(root, 'src/main.ts'), '');
    expect(collect()).toHaveLength(0);
  });
  it('detects modification during read and pathname inode substitution', () => {
    hooks.afterRead = () => writeFileSync(join(root, 'src/main.ts'), 'changed');
    expect(() => collect()).toThrow();
    hooks.afterRead = () => {
      renameSync(join(root, 'src/main.ts'), join(root, 'old'));
      writeFileSync(join(root, 'src/main.ts'), 'changed');
    };
    expect(() => collect()).toThrow();
    expect(collect().toString()).toBe('changed');
  });
});
