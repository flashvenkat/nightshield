import { constants, closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join, parse, resolve, sep } from 'node:path';
import { verifyOfflineDependencies, type OfflineDependencyArtifact, type OfflineDependencyVerification } from './offline-dependencies.js';

export interface NpmCacheLimits {
  maxArtifacts?: number;
  maxTotalBytes?: number;
}

const MAX_ARTIFACTS = 10_000;
const MAX_BYTES = 256 * 1024 * 1024;
const packagePathPattern = /^node_modules\/(?:@[^/@\\]+\/[^/@\\]+|[^/@\\]+)(?:\/node_modules\/(?:@[^/@\\]+\/[^/@\\]+|[^/@\\]+))*$/;
const registryPattern = /^https:\/\/registry\.npmjs\.org\/(?:@[a-zA-Z0-9._~-]+\/)?[a-zA-Z0-9._~-]+\/-\/[a-zA-Z0-9._~+-]+\.tgz$/;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function limit(value: number | undefined, maximum: number): number {
  const result = value ?? maximum;
  if (!Number.isSafeInteger(result) || result < 0 || result > maximum) throw new Error('Invalid cache limit');
  return result;
}

// Check every directory component, including ancestors of the supplied cache root.
// This is not an openat-based walk: the caller must prevent concurrent tree mutation.
function checkDirectories(path: string): void {
  const root = parse(path).root;
  let current = root;
  for (const part of path.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    if (!lstatSync(current).isDirectory()) throw new Error(`Not a real directory: ${current}`);
  }
}

/**
 * Load npm's sha512 content store without modifying it or accessing the network.
 * The lockfile must be trusted by the caller. The cache tree and its ancestors
 * must not be renamed or otherwise mutated concurrently during this operation;
 * Node does not expose the dirfd-relative walk needed to close directory races.
 * Returned verification owns copies, so callers need not reopen cache files.
 * Limits apply per package entry, even when multiple entries share a digest.
 */
export function loadNpmCache(trustedLockfileJson: string, cachePath: string, limits: NpmCacheLimits = {}): OfflineDependencyVerification {
  const maxArtifacts = limit(limits.maxArtifacts, MAX_ARTIFACTS);
  const maxTotalBytes = limit(limits.maxTotalBytes, MAX_BYTES);
  let lock: unknown;
  try { lock = JSON.parse(trustedLockfileJson); } catch { throw new Error('Invalid lockfile JSON'); }
  if (!record(lock) || lock.lockfileVersion !== 3 || !record(lock.packages) || !record(lock.packages[''])) {
    throw new Error('Expected an npm v3 package-lock with a root package');
  }
  if (typeof cachePath !== 'string' || !isAbsolute(cachePath)) throw new Error('Cache path must be absolute');
  const entries = Object.entries(lock.packages).filter(([path]) => path !== '');
  if (entries.length > maxArtifacts) throw new Error('Artifact count limit exceeded');
  const planned = entries.map(([path, entry]) => {
    if (!packagePathPattern.test(path) || path.split('/').some(part => part === '.' || part === '..')) throw new Error(`Unsupported package path: ${path}`);
    if (!record(entry) || entry.link !== undefined || typeof entry.resolved !== 'string' || !registryPattern.test(entry.resolved)) throw new Error(`Unsupported package source: ${path}`);
    if (typeof entry.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)) throw new Error(`Unsupported integrity: ${path}`);
    const encoded = entry.integrity.slice(7);
    const digest = Buffer.from(encoded, 'base64');
    if (digest.length !== 64 || digest.toString('base64') !== encoded) throw new Error(`Invalid integrity: ${path}`);
    return { path, hex: digest.toString('hex') };
  });
  const root = resolve(cachePath);
  const artifacts: OfflineDependencyArtifact[] = [];
  let total = 0;
  for (const { path, hex } of planned) {
    const directory = join(root, '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4));
    checkDirectories(directory);
    const filename = join(directory, hex.slice(4));
    // O_NONBLOCK avoids hanging on a FIFO substituted for the expected file.
    const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error('Cache artifact is not a regular file');
      if (!Number.isSafeInteger(stat.size) || stat.size > maxTotalBytes - total) throw new Error('Artifact byte limit exceeded');
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (count === 0) throw new Error('Cache artifact changed while reading');
        offset += count;
      }
      const extra = Buffer.alloc(1);
      if (readSync(fd, extra, 0, 1, null) !== 0) throw new Error('Cache artifact changed while reading');
      total += bytes.length;
      artifacts.push({ packagePath: path, bytes });
    } finally { closeSync(fd); }
  }
  return verifyOfflineDependencies(trustedLockfileJson, artifacts);
}
