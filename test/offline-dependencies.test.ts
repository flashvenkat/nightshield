import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { verifyOfflineDependencies, type OfflineDependencyArtifact } from '../src/offline-dependencies.js';

const digest = (bytes: Uint8Array) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
const first = Buffer.from('archive one');
const second = Buffer.from('archive two');
const pathA = 'node_modules/alpha';
const pathB = 'node_modules/alpha/node_modules/@scope/beta';
const entry = (name: string, bytes: Uint8Array) => ({
  version: '1.0.0', resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-1.0.0.tgz`, integrity: digest(bytes),
});
const baseline = () => ({ lockfileVersion: 3, packages: { '': {}, [pathA]: entry('alpha', first), [pathB]: entry('@scope/beta', second) } });
const artifacts = (): OfflineDependencyArtifact[] => [{ packagePath: pathA, bytes: first }, { packagePath: pathB, bytes: second }];
const verify = (lock: unknown, files = artifacts()) => verifyOfflineDependencies(JSON.stringify(lock), files);

describe('offline dependency artifact verification', () => {
  it('verifies every package by lock path independent of input order', () => {
    expect(verify(baseline(), artifacts().reverse()).packageCount).toBe(2);
    expect(verify({ lockfileVersion: 3, packages: { '': {} } }, []).packageCount).toBe(0);
  });
  it('retains private copies of verified bytes', () => {
    const input = Uint8Array.from(first);
    const verified = verify(baseline(), [{ packagePath: pathA, bytes: input }, artifacts()[1]]);
    input.fill(0);
    const exposed = verified.artifacts();
    exposed[0].bytes.fill(0);
    expect(Buffer.from(verified.artifacts()[0].bytes)).toEqual(first);
  });
  it('rejects changed, swapped, missing, duplicate and extra artifacts', () => {
    expect(() => verify(baseline(), [{ packagePath: pathA, bytes: Buffer.from('changed') }, artifacts()[1]])).toThrow('Integrity mismatch');
    expect(() => verify(baseline(), [{ packagePath: pathA, bytes: second }, { packagePath: pathB, bytes: first }])).toThrow('Integrity mismatch');
    expect(() => verify(baseline(), [artifacts()[0]])).toThrow('Missing artifact');
    expect(() => verify(baseline(), [...artifacts(), artifacts()[0]])).toThrow('Duplicate artifact');
    expect(() => verify(baseline(), [...artifacts(), { packagePath: 'extra', bytes: first }])).toThrow('Extra artifact');
  });
  it('rejects invalid or unsupported lock formats and package paths', () => {
    expect(() => verifyOfflineDependencies('{', [])).toThrow('Invalid lockfile JSON');
    for (const lock of [{}, { lockfileVersion: 2, packages: { '': {} } }, { lockfileVersion: 3, packages: {} }, { lockfileVersion: 3, packages: { '': {}, '../outside': entry('alpha', first) } }, { lockfileVersion: 3, packages: { '': {}, 'node_modules/..': entry('alpha', first) } }]) {
      expect(() => verify(lock, [])).toThrow();
    }
  });
  it('rejects links and non-registry archive sources', () => {
    for (const source of ['file:../alpha', 'git+https://github.com/a/b', 'https://example.com/a/-/a-1.tgz', 'http://registry.npmjs.org/a/-/a-1.tgz', 'https://registry.npmjs.org/a/-/a-1.tgz?x=1', 'https://registry.npmjs.org/a/-/a-1.tgz#x', 'https://user@registry.npmjs.org/a/-/a-1.tgz', 'https://registry.npmjs.org/a/-/a-1.tar.gz']) {
      const lock = baseline(); lock.packages[pathA].resolved = source;
      expect(() => verify(lock)).toThrow('Unsupported package source');
    }
    const lock = baseline();
    Object.assign(lock.packages[pathA], { link: true });
    expect(() => verify(lock)).toThrow('Unsupported package source');
    Object.assign(lock.packages[pathA], { link: false });
    expect(() => verify(lock)).toThrow('Unsupported package source');
  });
  it('rejects missing, weak, malformed, and multiple integrity tokens', () => {
    for (const integrity of ['', 'sha1-abc=', 'sha512-abc', `${digest(first)} ${digest(first)}`, `sha512-${'A'.repeat(85)}B==`]) {
      const lock = baseline(); lock.packages[pathA].integrity = integrity;
      expect(() => verify(lock)).toThrow(/integrity/i);
    }
    const lock = baseline(); Object.assign(lock.packages[pathA], { integrity: undefined });
    expect(() => verify(lock)).toThrow('Unsupported integrity');
  });
  it('accepts the source and path shapes in the repository lock, including optional packages', () => {
    const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
    const files: OfflineDependencyArtifact[] = [];
    for (const [path, value] of Object.entries(lock.packages)) {
      if (!path) continue;
      const bytes = Buffer.from(path);
      (value as { integrity: string }).integrity = digest(bytes);
      files.push({ packagePath: path, bytes });
    }
    expect(files.length).toBeGreaterThan(1);
    expect(verify(lock, files).packageCount).toBe(files.length);
  });
});
