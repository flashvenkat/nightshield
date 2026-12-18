import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Snapshot } from '../src/snapshot.js';
import { snapshotArchive } from '../src/snapshot-archive.js';

describe('snapshot archive', () => {
  it('encodes only snapshot files deterministically as regular files', () => {
    const snapshot = Snapshot.fromUntrustedFiles([
      { path: 'src/example.ts', executable: false, content: Buffer.from('example\n') },
      { path: 'bin/check', executable: true, content: Buffer.from('check\n') },
    ]);
    const archive = snapshotArchive(snapshot);
    expect(snapshotArchive(snapshot).equals(archive)).toBe(true);
    expect(execFileSync('/usr/bin/tar', ['-tf', '-'], { input: archive, encoding: 'utf8' }).trim().split('\n')).toEqual(['bin/check', 'src/example.ts']);
    const directory = mkdtempSync(join(tmpdir(), 'nightshield-archive-'));
    try {
      execFileSync('/usr/bin/tar', ['-xf', '-', '-C', directory], { input: archive });
      expect(readFileSync(join(directory, 'src/example.ts'), 'utf8')).toBe('example\n');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it('rejects paths too long for the fixed USTAR header', () => {
    const snapshot = Snapshot.fromUntrustedFiles([{ path: 'a'.repeat(101), executable: false, content: Buffer.alloc(0) }]);
    expect(() => snapshotArchive(snapshot)).toThrow('path exceeds');
  });
});
