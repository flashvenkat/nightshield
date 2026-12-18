import { describe, expect, it } from 'vitest';
import { Snapshot } from '../src/snapshot.js';
import { handoffWorkerCandidate } from '../src/worker-candidate.js';

const bytes = (text: string) => Buffer.from(text);
const makeBase = () => Snapshot.fromUntrustedFiles([
  { path: 'src/main.ts', executable: false, content: bytes('old') },
  { path: 'src/other.ts', executable: true, content: bytes('other') },
  { path: 'README.md', executable: false, content: bytes('readme') },
]);

describe('worker candidate handoff', () => {
  it('copies candidate bytes and preserves all other files and modes', () => {
    const base = makeBase();
    const candidate = bytes('new');
    const result = handoffWorkerCandidate(base, base.digest, 'src/main.ts', candidate);
    candidate.fill(0);
    const files = result.files();
    expect(files).toEqual([
      { path: 'README.md', executable: false, content: new Uint8Array(bytes('readme')) },
      { path: 'src/main.ts', executable: false, content: new Uint8Array(bytes('new')) },
      { path: 'src/other.ts', executable: true, content: new Uint8Array(bytes('other')) },
    ]);
    files[1].content.fill(0);
    expect(Buffer.from(result.files()[1].content).toString()).toBe('new');
    expect(Buffer.from(base.files()[1].content).toString()).toBe('old');
    expect(result.digest).not.toBe(base.digest);
  });

  it('rejects unchanged, missing, and executable targets', () => {
    const base = makeBase();
    expect(() => handoffWorkerCandidate(base, base.digest, 'src/main.ts', bytes('old'))).toThrow('unchanged');
    expect(() => handoffWorkerCandidate(base, base.digest, 'src/missing.ts', bytes('new'))).toThrow('missing');
    expect(() => handoffWorkerCandidate(base, base.digest, 'src/other.ts', bytes('new'))).toThrow('executable');
  });

  it.each(['README.md', '/src/main.ts', 'src/../main.ts', 'src/./main.ts', 'src//main.ts', 'src/main.js', 'src/main.ts\n', 'src/main\\x.ts'])('rejects unsafe path %j', (path) => {
    const base = makeBase();
    expect(() => handoffWorkerCandidate(base, base.digest, path, bytes('new'))).toThrow('path');
  });

  it('rejects invalid or mismatched independently authorized digests', () => {
    const base = makeBase();
    expect(() => handoffWorkerCandidate(base, '0'.repeat(64), 'src/main.ts', bytes('new'))).toThrow('mismatch');
    expect(() => handoffWorkerCandidate(base, base.digest.toUpperCase(), 'src/main.ts', bytes('new'))).toThrow('digest');
  });

  it('authenticates the single files() result rather than trusting digest or a later copy', () => {
    const base = makeBase();
    const evil = Snapshot.fromUntrustedFiles([
      { path: 'src/main.ts', executable: false, content: bytes('old') },
      { path: 'src/other.ts', executable: true, content: bytes('tampered') },
      { path: 'README.md', executable: false, content: bytes('readme') },
    ]);
    let calls = 0;
    class HostileSnapshot extends Snapshot {
      override files() { calls++; return evil.files(); }
    }
    const hostile = new HostileSnapshot(base.files(), base.digest);
    expect(() => handoffWorkerCandidate(hostile, base.digest, 'src/main.ts', bytes('new'))).toThrow('mismatch');
    expect(calls).toBe(1);
    calls = 0;
    class SwitchingSnapshot extends Snapshot {
      override files() { return ++calls === 1 ? base.files() : evil.files(); }
    }
    const switching = new SwitchingSnapshot(base.files(), base.digest);
    const result = handoffWorkerCandidate(switching, base.digest, 'src/main.ts', bytes('new'));
    expect(calls).toBe(1);
    expect(Buffer.from(result.files()[2].content).toString()).toBe('other');
  });

  it('rejects oversized, binary and invalid UTF-8 output', () => {
    const base = makeBase();
    expect(() => handoffWorkerCandidate(base, base.digest, 'src/main.ts', new Uint8Array(1024 * 1024 + 1))).toThrow('size');
    expect(() => handoffWorkerCandidate(base, base.digest, 'src/main.ts', new Uint8Array([65, 0, 66]))).toThrow('text');
    expect(() => handoffWorkerCandidate(base, base.digest, 'src/main.ts', new Uint8Array([0xff]))).toThrow('UTF-8');
  });
});
