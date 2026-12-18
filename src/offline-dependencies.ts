import { createHash, timingSafeEqual } from 'node:crypto';

/** One archive per non-root package-lock packages key, including optional packages. */
export interface OfflineDependencyArtifact {
  packagePath: string;
  bytes: Uint8Array;
}

export class OfflineDependencyVerification {
  readonly #artifacts: OfflineDependencyArtifact[];
  readonly packageCount: number;

  constructor(artifacts: readonly OfflineDependencyArtifact[], token: symbol) {
    if (token !== verifiedToken) throw new Error('Verified artifacts required');
    this.#artifacts = artifacts.map(({ packagePath, bytes }) => ({ packagePath, bytes: Uint8Array.from(bytes) }));
    this.packageCount = this.#artifacts.length;
    Object.freeze(this);
  }

  artifacts(): OfflineDependencyArtifact[] {
    return this.#artifacts.map(({ packagePath, bytes }) => ({ packagePath, bytes: Uint8Array.from(bytes) }));
  }
}

const verifiedToken = Symbol('verified offline dependency artifacts');

const packagePathPattern = /^node_modules\/(?:@[^/@\\]+\/[^/@\\]+|[^/@\\]+)(?:\/node_modules\/(?:@[^/@\\]+\/[^/@\\]+|[^/@\\]+))*$/;
const registryArchivePattern = /^https:\/\/registry\.npmjs\.org\/(?:@[a-zA-Z0-9._~-]+\/)?[a-zA-Z0-9._~-]+\/-\/[a-zA-Z0-9._~+-]+\.tgz$/;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Verify supplied archive bytes against a caller-trusted npm v3 package-lock.
 * Trust in the lockfile is an external prerequisite, not established here.
 * This deliberately accepts only npmjs HTTPS tarballs and one SHA-512 SRI per
 * package; links, workspaces, other registries, and other SRI forms fail closed.
 * It neither installs/extracts packages nor runs scripts or accesses a network.
 * Matching bytes do not establish package safety or authorize execution. The
 * returned object retains private copies; callers must use its copies afterwards,
 * not reopen mutable artifact paths.
 */
export function verifyOfflineDependencies(
  trustedLockfileJson: string,
  artifacts: readonly OfflineDependencyArtifact[],
): OfflineDependencyVerification {
  let lock: unknown;
  try { lock = JSON.parse(trustedLockfileJson); } catch { throw new Error('Invalid lockfile JSON'); }
  if (!record(lock) || lock.lockfileVersion !== 3 || !record(lock.packages) || !record(lock.packages[''])) {
    throw new Error('Expected an npm v3 package-lock with a root package');
  }
  if (!Array.isArray(artifacts)) throw new Error('Artifacts must be an array');
  const supplied = new Map<string, Uint8Array>();
  for (const artifact of artifacts) {
    if (!record(artifact) || typeof artifact.packagePath !== 'string' || !(artifact.bytes instanceof Uint8Array)) {
      throw new Error('Invalid artifact');
    }
    if (supplied.has(artifact.packagePath)) throw new Error(`Duplicate artifact: ${artifact.packagePath}`);
    supplied.set(artifact.packagePath, Uint8Array.from(artifact.bytes));
  }
  const verified: OfflineDependencyArtifact[] = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === '') continue;
    if (!packagePathPattern.test(path) || path.split('/').some(part => part === '.' || part === '..')) {
      throw new Error(`Unsupported package path: ${path}`);
    }
    if (!record(entry) || entry.link !== undefined || typeof entry.resolved !== 'string' || !registryArchivePattern.test(entry.resolved)) {
      throw new Error(`Unsupported package source: ${path}`);
    }
    if (typeof entry.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)) {
      throw new Error(`Unsupported integrity: ${path}`);
    }
    const encoded = entry.integrity.slice(7);
    const expected = Buffer.from(encoded, 'base64');
    if (expected.length !== 64 || expected.toString('base64') !== encoded) throw new Error(`Invalid integrity: ${path}`);
    const bytes = supplied.get(path);
    if (!bytes) throw new Error(`Missing artifact: ${path}`);
    const actual = createHash('sha512').update(bytes).digest();
    if (!timingSafeEqual(actual, expected)) throw new Error(`Integrity mismatch: ${path}`);
    supplied.delete(path);
    verified.push({ packagePath: path, bytes });
  }
  if (supplied.size) throw new Error(`Extra artifact: ${supplied.keys().next().value}`);
  return new OfflineDependencyVerification(verified, verifiedToken);
}
