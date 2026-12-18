import { createHash } from 'node:crypto';
import { Snapshot } from './snapshot.js';
import { snapshotArchive } from './snapshot-archive.js';

const MAX_PROMPT_BYTES = 64 * 1024;
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;

/**
 * Prepare copied, independently authenticated input bytes only. This is not a
 * container launcher, an authorization decision, a secret scan, or a candidate
 * contract. The expected hashes and target path must come from a trusted,
 * independent authorization decision. Never execute these bytes on the host.
 *
 * No trusted worker image or worker/provider/output protocol is established yet;
 * in particular this helper must not be treated as permission to start Docker.
 */
export function prepareEngineerInput(options: Readonly<{
  snapshot: Snapshot;
  expectedSnapshotDigest: string;
  prompt: Uint8Array;
  expectedPromptSha256: string;
  authorizedPath: string;
}>): Readonly<{ snapshotArchive(): Buffer; prompt(): Buffer; authorizedPath: string }> {
  const { snapshot, expectedSnapshotDigest, prompt, expectedPromptSha256, authorizedPath } = options;
  if (!(snapshot instanceof Snapshot) || typeof expectedSnapshotDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSnapshotDigest)) {
    throw new Error('Independently authorized snapshot digest required');
  }
  if (typeof authorizedPath !== 'string' || !/^src\/[A-Za-z0-9_./-]+\.ts$/.test(authorizedPath) ||
      authorizedPath.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Unsafe authorized path');
  }
  // Authenticate the exact single files() result, not an overridable digest or
  // a second read from an externally supplied Snapshot subclass.
  const verified = new Snapshot(snapshot.files(), expectedSnapshotDigest);
  const target = verified.files().find(file => file.path === authorizedPath);
  if (!target || target.executable) throw new Error('Authorized source file missing or executable');

  if (!(prompt instanceof Uint8Array) || typeof expectedPromptSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedPromptSha256)) {
    throw new Error('Independently authorized prompt digest required');
  }
  const length: number = typedArrayByteLength.call(prompt);
  if (length === 0 || length > MAX_PROMPT_BYTES) throw new Error('Invalid prompt size');
  const promptCopy = new Uint8Array(length);
  Uint8Array.prototype.set.call(promptCopy, prompt);
  if (createHash('sha256').update(promptCopy).digest('hex') !== expectedPromptSha256) throw new Error('Prompt digest mismatch');
  try { new TextDecoder('utf-8', { fatal: true }).decode(promptCopy); }
  catch { throw new Error('Prompt must be UTF-8 text'); }
  if (promptCopy.includes(0)) throw new Error('Prompt must be text');
  const archive = snapshotArchive(verified);
  return Object.freeze({ snapshotArchive: () => Buffer.from(archive), prompt: () => Buffer.from(promptCopy), authorizedPath });
}
