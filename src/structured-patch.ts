import { createHash } from 'node:crypto';
import { Snapshot } from './snapshot.js';
import { handoffWorkerCandidate } from './worker-candidate.js';

const MAX_REPLACEMENT_BYTES = 1024 * 1024;
const MAX_PATH_BYTES = 4096;
// JSON escaping can expand each replacement byte to six ASCII bytes.
const MAX_PATCH_BYTES = 6 * MAX_REPLACEMENT_BYTES + 6 * MAX_PATH_BYTES + 1024;

/** Validate a single-file structured replacement; downstream diff verification is still required. */
export function applyStructuredPatch(base: Snapshot, baseDigest: string, authorizedPath: string, patch: unknown): Snapshot {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch) ||
      (Object.getPrototypeOf(patch) !== Object.prototype && Object.getPrototypeOf(patch) !== null)) {
    throw new Error('Patch must be a JSON object');
  }
  const keys = Reflect.ownKeys(patch);
  if (keys.length !== 3 || !['path', 'originalSha256', 'replacement'].every((key) => keys.includes(key))) {
    throw new Error('Invalid patch fields');
  }
  const values = ['path', 'originalSha256', 'replacement'].map((key) => Object.getOwnPropertyDescriptor(patch, key));
  if (values.some((descriptor) => !descriptor || !descriptor.enumerable || !('value' in descriptor) || typeof descriptor.value !== 'string')) {
    throw new Error('Patch fields must be JSON strings');
  }
  const [path, originalSha256, replacement] = values.map((descriptor) => descriptor!.value as string);
  if (path.length > MAX_PATH_BYTES || Buffer.byteLength(path, 'utf8') > MAX_PATH_BYTES ||
      replacement.length > MAX_REPLACEMENT_BYTES || Buffer.byteLength(replacement, 'utf8') > MAX_REPLACEMENT_BYTES) {
    throw new Error('Patch size limit exceeded');
  }
  if (originalSha256.length !== 64 || !/^[a-f0-9]{64}$/.test(originalSha256)) throw new Error('Invalid original SHA256');
  if (Buffer.byteLength(JSON.stringify({ path, originalSha256, replacement }), 'utf8') > MAX_PATCH_BYTES) {
    throw new Error('Patch size limit exceeded');
  }
  if (path !== authorizedPath) throw new Error('Unauthorized patch path');
  const candidate = Buffer.from(replacement, 'utf8');
  if (candidate.toString('utf8') !== replacement) throw new Error('Replacement must be valid UTF-8 text');

  // Read potentially overridden files() only once, then authenticate and use that copy throughout.
  const authenticated = new Snapshot(base.files(), baseDigest);
  const target = authenticated.files().find((file) => file.path === authorizedPath);
  if (!target || target.executable) throw new Error('Authorized source file missing or executable');
  if (createHash('sha256').update(target.content).digest('hex') !== originalSha256) throw new Error('Original SHA256 mismatch');
  try { new TextDecoder('utf-8', { fatal: true }).decode(target.content); }
  catch { throw new Error('Original must be UTF-8 text'); }
  if (target.content.includes(0)) throw new Error('Original must be text');
  return handoffWorkerCandidate(authenticated, baseDigest, authorizedPath, candidate);
}
