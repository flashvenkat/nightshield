import { createHash } from 'node:crypto';

/** A regular file only; symlinks, devices and filesystem metadata are not represented. */
export interface SnapshotFile {
  readonly path: string;
  readonly executable: boolean;
  readonly content: Uint8Array;
}

const MAX_FILES = 10_000;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_PATH_BYTES = 4096;
const UNTRUSTED_COPY = Symbol('untrusted snapshot copy');

/**
 * An in-memory, bounded copy of explicitly supplied file bytes. Matching a digest
 * establishes integrity only: the expected digest must come from a trusted verifier.
 * This type does not scan a repository or establish dependency provenance.
 */
export class Snapshot {
  readonly #files: SnapshotFile[];
  readonly digest: string;

  /** Construct a bounded copy without asserting external authentication. */
  static fromUntrustedFiles(files: readonly SnapshotFile[]): Snapshot {
    return new Snapshot(files, UNTRUSTED_COPY);
  }

  constructor(files: readonly SnapshotFile[], expectedDigest: string | typeof UNTRUSTED_COPY) {
    if (expectedDigest !== UNTRUSTED_COPY && (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest))) throw new Error('Trusted snapshot digest required');
    if (files.length > MAX_FILES) throw new Error('Snapshot file limit exceeded');
    let total = 0;
    const copies: SnapshotFile[] = [];
    for (const file of files) {
      if (typeof file.path !== 'string' || !file.path || Buffer.byteLength(file.path) > MAX_PATH_BYTES ||
          file.path.includes('\\') || file.path.includes('\0') ||
          Buffer.from(file.path).toString('utf8') !== file.path ||
          file.path.split('/').some((part) => !part || part === '.' || part === '..') ||
          typeof file.executable !== 'boolean' || !(file.content instanceof Uint8Array)) {
        throw new Error('Invalid snapshot file');
      }
      total += file.content.byteLength;
      if (total > MAX_BYTES) throw new Error('Snapshot size limit exceeded');
      copies.push({ path: file.path, executable: file.executable, content: Uint8Array.from(file.content) });
    }
    copies.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    const names = new Set(copies.map((file) => file.path));
    if (names.size !== copies.length) throw new Error('Duplicate snapshot path');
    for (const file of copies) {
      const parts = file.path.split('/');
      for (let i = 1; i < parts.length; i++) {
        if (names.has(parts.slice(0, i).join('/'))) throw new Error('Conflicting snapshot path');
      }
    }
    const hash = createHash('sha256');
    hash.update('nightshield-snapshot-v1\0');
    for (const file of copies) {
      const path = Buffer.from(file.path);
      const lengths = Buffer.alloc(12);
      lengths.writeUInt32BE(path.length, 0);
      lengths.writeBigUInt64BE(BigInt(file.content.byteLength), 4);
      hash.update(lengths).update(path).update(file.executable ? '\x01' : '\x00').update(file.content);
    }
    const digest = hash.digest('hex');
    if (expectedDigest !== UNTRUSTED_COPY && digest !== expectedDigest) throw new Error('Snapshot digest mismatch');
    this.#files = copies;
    this.digest = digest;
    Object.freeze(this);
  }

  /** Copies are returned so callers cannot mutate the verified snapshot. */
  files(): SnapshotFile[] {
    return this.#files.map((file) => ({ ...file, content: Uint8Array.from(file.content) }));
  }
}
