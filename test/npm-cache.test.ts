import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadNpmCache } from '../src/npm-cache.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const bytes = Buffer.from('test archive');
const integrity = (data: Buffer) => `sha512-${createHash('sha512').update(data).digest('base64')}`;
const entry = (data = bytes) => ({ resolved: 'https://registry.npmjs.org/a/-/a-1.tgz', integrity: integrity(data) });
const lock = (packages: Record<string, unknown> = { 'node_modules/a': entry() }) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...packages } });
function setup() { const root = mkdtempSync(join(tmpdir(), 'nightshield-cache-test-')); roots.push(root); return root; }
function artifact(root: string, data = bytes) {
  const hex = createHash('sha512').update(data).digest('hex');
  return join(root, '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
}
function put(root: string, data = bytes) { const path = artifact(root, data); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); return path; }

describe('read-only npm cache loader', () => {
  it('loads and verifies the complete set, preserving independent copies and cache bytes', () => {
    const root = setup(); const second = Buffer.from('second');
    const file = put(root); put(root, second);
    const verified = loadNpmCache(lock({ 'node_modules/a': entry(), 'node_modules/b': entry(second) }), root);
    expect(verified.packageCount).toBe(2);
    verified.artifacts()[0].bytes.fill(0);
    expect(Buffer.from(verified.artifacts()[0].bytes)).toEqual(bytes);
    expect(readFileSync(file)).toEqual(bytes);
  });
  it('rejects missing and corrupt artifacts', () => {
    const root = setup();
    expect(() => loadNpmCache(lock(), root)).toThrow();
    const file = put(root); writeFileSync(file, 'wrong');
    expect(() => loadNpmCache(lock(), root)).toThrow('Integrity mismatch');
  });
  it('rejects traversal, invalid sources and invalid integrity before reading the cache', () => {
    const root = setup();
    for (const path of ['../outside', 'node_modules/..', 'node_modules/a/../../outside']) {
      expect(() => loadNpmCache(lock({ [path]: entry() }), root)).toThrow('Unsupported package path');
    }
    for (const resolved of ['file:../x', 'https://example.com/a/-/a-1.tgz', 'https://registry.npmjs.org/a/-/a-1.tgz?x']) {
      expect(() => loadNpmCache(lock({ 'node_modules/a': { ...entry(), resolved } }), root)).toThrow('Unsupported package source');
    }
    for (const bad of ['sha1-abc', 'sha512-../../x', `${integrity(bytes)} ${integrity(bytes)}`, `sha512-${'A'.repeat(85)}B==`]) {
      expect(() => loadNpmCache(lock({ 'node_modules/a': { ...entry(), integrity: bad } }), root)).toThrow(/integrity/i);
    }
    expect(() => loadNpmCache('{', root)).toThrow('Invalid lockfile JSON');
    expect(() => loadNpmCache(JSON.stringify({ lockfileVersion: 2, packages: { '': {} } }), root)).toThrow('npm v3');
  });
  it('rejects symlinked files and directories and nonregular files', () => {
    const root = setup(); const file = put(root);
    rmSync(file); const target = join(root, 'target'); writeFileSync(target, bytes); symlinkSync(target, file);
    expect(() => loadNpmCache(lock(), root)).toThrow();
    rmSync(file); mkdirSync(file);
    expect(() => loadNpmCache(lock(), root)).toThrow('not a regular file');
    rmSync(file, { recursive: true });
    const directory = dirname(file); rmSync(directory, { recursive: true });
    const real = join(root, 'real'); mkdirSync(real); symlinkSync(real, directory);
    expect(() => loadNpmCache(lock(), root)).toThrow('Not a real directory');
  });
  it('enforces count and total byte limits including shared content', () => {
    const root = setup(); put(root);
    const two = lock({ 'node_modules/a': entry(), 'node_modules/b': entry() });
    expect(() => loadNpmCache(two, root, { maxArtifacts: 1 })).toThrow('count limit');
    expect(() => loadNpmCache(two, root, { maxTotalBytes: bytes.length * 2 - 1 })).toThrow('byte limit');
    expect(loadNpmCache(two, root, { maxArtifacts: 2, maxTotalBytes: bytes.length * 2 }).packageCount).toBe(2);
    for (const maxArtifacts of [-1, Infinity, 1.5, 10001]) expect(() => loadNpmCache(lock(), root, { maxArtifacts })).toThrow('Invalid cache limit');
    expect(loadNpmCache(lock({}), root, { maxArtifacts: 0, maxTotalBytes: 0 }).packageCount).toBe(0);
  });
});
