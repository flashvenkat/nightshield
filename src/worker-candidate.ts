import { Snapshot } from './snapshot.js';

const MAX_CANDIDATE_BYTES = 1024 * 1024;
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;

/**
 * Pure handoff of untrusted worker bytes onto an independently authenticated base.
 * This is not diff safety, functional verification, authorization provenance, or
 * live-readiness approval. Full downstream diff verification remains required.
 */
export function handoffWorkerCandidate(base: Snapshot, authorizedDigest: string, authorizedPath: string, candidate: Uint8Array): Snapshot {
  if (typeof authorizedPath !== 'string' || !/^src\/[A-Za-z0-9_./-]+\.ts$/.test(authorizedPath) ||
      authorizedPath.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Unsafe authorized path');
  }

  // Authenticate exactly the material returned by the potentially overridden method,
  // not the input object's digest or a second call to its files() method.
  const authenticated = new Snapshot(base.files(), authorizedDigest);
  const files = authenticated.files();
  const target = files.find((file) => file.path === authorizedPath);
  if (!target || target.executable) throw new Error('Authorized source file missing or executable');

  if (!(candidate instanceof Uint8Array)) throw new Error('Candidate bytes required');
  const length: number = typedArrayByteLength.call(candidate);
  if (length > MAX_CANDIDATE_BYTES) throw new Error('Candidate size limit exceeded');
  const copy = new Uint8Array(length);
  Uint8Array.prototype.set.call(copy, candidate);
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(copy);
  } catch { throw new Error('Candidate must be UTF-8 text'); }
  if (copy.includes(0)) throw new Error('Candidate must be text');
  if (Buffer.from(copy).equals(Buffer.from(target.content))) throw new Error('Candidate is unchanged');

  return Snapshot.fromUntrustedFiles(files.map((file) => file.path === authorizedPath ? { ...file, content: copy } : file));
}
