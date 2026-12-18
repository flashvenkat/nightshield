import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Snapshot } from '../src/snapshot.js';

// Independently calculated canonical digest for one non-executable file, a = 'x'.
const digest = createHash('sha256').update(Buffer.concat([
  Buffer.from('nightshield-snapshot-v1\0'),
  Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1]),
  Buffer.from('a'), Buffer.from([0]), Buffer.from('x'),
])).digest('hex');

describe('snapshot integrity primitive', () => {
  it('copies input and output so verified bytes cannot be mutated', () => {
    const content = Buffer.from('x');
    const snapshot = new Snapshot([{ path: 'a', executable: false, content }], digest);
    content[0] = 0;
    snapshot.files()[0].content[0] = 0;
    expect(Buffer.from(snapshot.files()[0].content).toString()).toBe('x');
    expect(snapshot.digest).toBe(digest);
  });
  it('can copy and fingerprint untrusted bytes without asserting authentication', () => {
    const snapshot = Snapshot.fromUntrustedFiles([{ path: 'a', executable: false, content: Buffer.from('x') }]);
    expect(snapshot.digest).toBe(digest);
  });
  it('rejects a mismatched or unauthenticated-format digest', () => {
    expect(() => new Snapshot([{ path: 'a', executable: true, content: Buffer.from('x') }], digest)).toThrow('mismatch');
    expect(() => new Snapshot([], 'sha256:123')).toThrow('digest required');
  });
  it.each(['/a', '../a', 'a/../b', 'a//b', 'a\\b', 'a\0b', '.', '\ud800'])('rejects unsafe path %j', (path) => {
    expect(() => new Snapshot([{ path, executable: false, content: Buffer.from('x') }], digest)).toThrow('Invalid snapshot');
  });
  it('rejects duplicate and file/directory conflicting paths', () => {
    const file = { path: 'a', executable: false, content: Buffer.from('x') };
    expect(() => new Snapshot([file, file], digest)).toThrow('Duplicate');
    expect(() => new Snapshot([file, { ...file, path: 'a/b' }], digest)).toThrow('Conflicting');
  });
  it('rejects more than the file limit', () => {
    expect(() => new Snapshot(Array.from({ length: 10_001 }, (_, i) => ({ path: `${i}`, executable: false, content: new Uint8Array() })), digest)).toThrow('file limit');
  });
});
