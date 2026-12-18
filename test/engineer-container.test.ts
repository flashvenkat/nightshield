import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { prepareEngineerInput } from '../src/engineer-container.js';
import { Snapshot } from '../src/snapshot.js';

const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const base = () => Snapshot.fromUntrustedFiles([{ path: 'src/main.ts', executable: false, content: Buffer.from('old') }]);
function options() {
  const snapshot = base();
  const prompt = Buffer.from('Repair the authorized file.');
  return { snapshot, expectedSnapshotDigest: snapshot.digest, prompt, expectedPromptSha256: hash(prompt), authorizedPath: 'src/main.ts' };
}

describe('engineer input preparation (no launch)', () => {
  it('authenticates and returns independent copies', () => {
    const input = options();
    const result = prepareEngineerInput(input);
    const archive = result.snapshotArchive();
    expect(archive.includes(Buffer.from('old'))).toBe(true);
    input.prompt.fill(0);
    result.prompt().fill(0);
    archive.fill(0);
    expect(result.prompt().toString()).toBe('Repair the authorized file.');
    expect(result.snapshotArchive().includes(Buffer.from('old'))).toBe(true);
    expect(result.authorizedPath).toBe('src/main.ts');
  });

  it('rejects mismatched and malformed independently supplied digests', () => {
    const input = options();
    expect(() => prepareEngineerInput({ ...input, expectedSnapshotDigest: '0'.repeat(64) })).toThrow('mismatch');
    expect(() => prepareEngineerInput({ ...input, expectedSnapshotDigest: input.expectedSnapshotDigest.toUpperCase() })).toThrow('digest');
    expect(() => prepareEngineerInput({ ...input, expectedPromptSha256: '0'.repeat(64) })).toThrow('mismatch');
    expect(() => prepareEngineerInput({ ...input, expectedPromptSha256: 'invalid' })).toThrow('digest');
  });

  it('uses only the one authenticated files() result', () => {
    const input = options();
    const evil = Snapshot.fromUntrustedFiles([{ path: 'src/main.ts', executable: false, content: Buffer.from('evil') }]);
    let calls = 0;
    class SwitchingSnapshot extends Snapshot {
      override files() { return ++calls === 1 ? input.snapshot.files() : evil.files(); }
    }
    const result = prepareEngineerInput({ ...input, snapshot: new SwitchingSnapshot(input.snapshot.files(), input.snapshot.digest) });
    expect(calls).toBe(1);
    expect(result.snapshotArchive().includes(Buffer.from('evil'))).toBe(false);
    calls = 0;
    class HostileSnapshot extends Snapshot {
      override files() { calls++; return evil.files(); }
    }
    expect(() => prepareEngineerInput({ ...input, snapshot: new HostileSnapshot(input.snapshot.files(), input.snapshot.digest) })).toThrow('mismatch');
    expect(calls).toBe(1);
  });

  it.each(['src/../main.ts', 'src//main.ts', '/src/main.ts', 'src/main.js', 'src/main.ts\n'])('rejects unsafe target %j', authorizedPath => {
    expect(() => prepareEngineerInput({ ...options(), authorizedPath })).toThrow('path');
  });

  it('requires an existing non-executable target', () => {
    const input = options();
    expect(() => prepareEngineerInput({ ...input, authorizedPath: 'src/missing.ts' })).toThrow('missing');
    const snapshot = Snapshot.fromUntrustedFiles([{ path: 'src/main.ts', executable: true, content: Buffer.from('old') }]);
    expect(() => prepareEngineerInput({ ...input, snapshot, expectedSnapshotDigest: snapshot.digest })).toThrow('executable');
  });

  it('rejects empty, oversized, binary, and invalid UTF-8 prompts', () => {
    for (const prompt of [Buffer.alloc(0), Buffer.alloc(65537), Buffer.from([0]), Buffer.from([255])]) {
      expect(() => prepareEngineerInput({ ...options(), prompt, expectedPromptSha256: hash(prompt) })).toThrow();
    }
  });
});
