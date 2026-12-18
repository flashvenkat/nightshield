import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Snapshot } from '../src/snapshot.js';
import { applyStructuredPatch } from '../src/structured-patch.js';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const makeBase = (content: Uint8Array = Buffer.from('old')) => Snapshot.fromUntrustedFiles([
  { path: 'src/main.ts', executable: false, content },
  { path: 'src/other.ts', executable: true, content: Buffer.from('other') },
]);
const patch = (replacement = 'new') => ({ path: 'src/main.ts', originalSha256: sha('old'), replacement });

describe('structured patch', () => {
  it('replaces only the authorized file without mutating the base', () => {
    const base = makeBase();
    const result = applyStructuredPatch(base, base.digest, 'src/main.ts', patch('héllo 🌍'));
    expect(result.files()).toEqual([
      { path: 'src/main.ts', executable: false, content: new Uint8Array(Buffer.from('héllo 🌍')) },
      { path: 'src/other.ts', executable: true, content: new Uint8Array(Buffer.from('other')) },
    ]);
    expect(Buffer.from(base.files()[0].content).toString()).toBe('old');
    expect(result.digest).not.toBe(base.digest);
  });

  it('accepts empty replacement and the exact byte limit', () => {
    const base = makeBase();
    expect(applyStructuredPatch(base, base.digest, 'src/main.ts', patch('')).files()[0].content.length).toBe(0);
    expect(applyStructuredPatch(base, base.digest, 'src/main.ts', patch('x'.repeat(1024 * 1024))).files()[0].content.length).toBe(1024 * 1024);
  });

  it('rejects non-JSON objects, wrong fields, wrong types and accessors', () => {
    const base = makeBase();
    const accessor = { ...patch(), get replacement() { throw new Error('getter invoked'); } };
    for (const input of [null, [], 'patch', new Date(), { ...patch(), extra: 1 },
      { path: 'src/main.ts', replacement: 'x' }, { ...patch(), replacement: 3 }, accessor,
      { ...patch(), [Symbol('extra')]: true }]) {
      expect(() => applyStructuredPatch(base, base.digest, 'src/main.ts', input)).toThrow();
    }
  });

  it('rejects unauthorized paths and stale or invalid hashes and snapshot digests', () => {
    const base = makeBase();
    expect(() => applyStructuredPatch(base, base.digest, 'src/main.ts', { ...patch(), path: 'src/other.ts' })).toThrow('path');
    expect(() => applyStructuredPatch(base, base.digest, 'src/main.ts', { ...patch(), originalSha256: sha('other') })).toThrow('SHA256');
    expect(() => applyStructuredPatch(base, base.digest, 'src/main.ts', { ...patch(), originalSha256: sha('old').toUpperCase() })).toThrow('SHA256');
    expect(() => applyStructuredPatch(base, '0'.repeat(64), 'src/main.ts', patch())).toThrow('mismatch');
    expect(() => applyStructuredPatch(base, base.digest, 'src/missing.ts', { ...patch(), path: 'src/missing.ts' })).toThrow('missing');
    expect(() => applyStructuredPatch(base, base.digest, 'src/other.ts', { ...patch(), path: 'src/other.ts' })).toThrow('executable');
  });

  it('delegates path safety to the worker handoff even for an existing file', () => {
    const base = Snapshot.fromUntrustedFiles([{ path: 'README.md', executable: false, content: Buffer.from('old') }]);
    expect(() => applyStructuredPatch(base, base.digest, 'README.md', { ...patch(), path: 'README.md' })).toThrow('path');
  });

  it('rejects unchanged, binary, invalid Unicode and oversized content', () => {
    const base = makeBase();
    for (const replacement of ['old', 'a\0b', '\ud800', 'x'.repeat(1024 * 1024 + 1), 'é'.repeat(524289)]) {
      expect(() => applyStructuredPatch(base, base.digest, 'src/main.ts', patch(replacement))).toThrow();
    }
    for (const content of [Buffer.from([0xff]), Buffer.from([65, 0, 66])]) {
      const binary = makeBase(content);
      expect(() => applyStructuredPatch(binary, binary.digest, 'src/main.ts', { ...patch(), originalSha256: sha(content) })).toThrow();
    }
    expect(() => applyStructuredPatch(base, base.digest, 'x'.repeat(4097), { ...patch(), path: 'x'.repeat(4097) })).toThrow('size');
  });

  it('authenticates exactly one read of an overridden base', () => {
    const base = makeBase();
    const evil = makeBase(Buffer.from('evil'));
    let calls = 0;
    class SwitchingSnapshot extends Snapshot {
      override files() { return ++calls === 1 ? base.files() : evil.files(); }
    }
    const switching = new SwitchingSnapshot(base.files(), base.digest);
    const result = applyStructuredPatch(switching, base.digest, 'src/main.ts', patch());
    expect(calls).toBe(1);
    expect(Buffer.from(result.files()[0].content).toString()).toBe('new');
    calls = 0;
    class HostileSnapshot extends Snapshot {
      override files() { calls++; return evil.files(); }
    }
    const hostile = new HostileSnapshot(base.files(), base.digest);
    expect(() => applyStructuredPatch(hostile, base.digest, 'src/main.ts', patch())).toThrow('mismatch');
    expect(calls).toBe(1);
  });
});
