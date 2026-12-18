import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, link, unlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { Snapshot, type SnapshotFile } from './snapshot.js';

const format = 'nightshield.candidate.v1';
const maxBytes = 160 * 1024 * 1024;
const idPattern = /^[A-Za-z0-9_-]{1,80}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const keys = (v: Record<string, unknown>, expected: string[]) => Object.keys(v).sort((a, b) => a.localeCompare(b)).join(',') === expected.slice().sort((a, b) => a.localeCompare(b)).join(',');

function authorize(operationId: string, expectedDigest: string): void {
  if (typeof operationId !== 'string' || !idPattern.test(operationId) || typeof expectedDigest !== 'string' || !digestPattern.test(expectedDigest)) {
    throw new Error('Authorized operation and snapshot digest required');
  }
}

/**
 * Linux local-filesystem candidate storage. The existing directory and every parent
 * must be trusted, private to this service and protected from replacement, including
 * by other processes with the same uid. The filesystem must honor fsync and hard-link
 * atomicity; /proc/self/fd must be available. Not a defense against a privileged or
 * same-uid attacker. An independent authority must supply the operation and digest;
 * the on-disk checksum is only a corruption check, not a MAC or authorization.
 * Recovery only returns bytes; it never applies or replays a candidate.
 */
export class CandidateStore {
  readonly #directory: string;
  constructor(directory: string) {
    if (typeof directory !== 'string' || !isAbsolute(directory) || process.platform !== 'linux') throw new Error('Trusted private Linux directory required');
    this.#directory = directory;
  }

  async #openDirectory(): Promise<FileHandle> {
    const before = await lstat(this.#directory);
    if (!before.isDirectory() || before.isSymbolicLink() || (before.mode & 0o7777) !== 0o700 ||
        typeof process.getuid !== 'function' || before.uid !== process.getuid()) throw new Error('Trusted private directory required');
    const dir = await open(this.#directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const after = await dir.stat();
      if (after.dev !== before.dev || after.ino !== before.ino || !after.isDirectory() ||
          (after.mode & 0o7777) !== 0o700 || after.uid !== process.getuid()) throw new Error('Candidate directory changed');
      return dir;
    } catch (error) { await dir.close(); throw error; }
  }

  /** Atomically publish once. Failure after publication is ambiguous: reconcile by load. */
  async save(operationId: string, snapshot: Snapshot, expectedDigest: string): Promise<void> {
    authorize(operationId, expectedDigest);
    if (!(snapshot instanceof Snapshot)) throw new Error('Snapshot required');
    // Verify the actual returned bytes, not an overridable digest property.
    const verified = new Snapshot(snapshot.files(), expectedDigest);
    const payload = JSON.stringify({ format, operationId, files: verified.files().map(f => ({ path: f.path, executable: f.executable, content: Buffer.from(f.content).toString('base64') })) });
    const serialized = JSON.stringify({ payload, sha256: hash(payload) });
    if (Buffer.byteLength(serialized) > maxBytes) throw new Error('Candidate too large');
    const dir = await this.#openDirectory();
    const root = `/proc/self/fd/${dir.fd}`;
    const temp = `${root}/.candidate-${randomUUID()}.tmp`;
    const destination = `${root}/${operationId}.json`;
    let created = false;
    try {
      const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      created = true;
      try { await file.writeFile(serialized, 'utf8'); await file.sync(); } finally { await file.close(); }
      // link is atomic and fails if *any* destination already exists, including a symlink.
      await link(temp, destination);
      await dir.sync();
    } finally {
      try { if (created) { await unlink(temp); await dir.sync(); } } finally { await dir.close(); }
    }
  }

  /** Missing returns null; any incomplete, incompatible or unauthorized record fails closed. */
  async load(operationId: string, expectedDigest: string): Promise<Snapshot | null> {
    authorize(operationId, expectedDigest);
    const dir = await this.#openDirectory();
    try {
      let file: FileHandle;
      try { file = await open(`/proc/self/fd/${dir.fd}/${operationId}.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o7777) !== 0o600 || stat.size < 1 || stat.size > maxBytes) throw new Error('Invalid candidate file');
        const data = Buffer.alloc(stat.size + 1);
        let length = 0;
        while (length < data.length) {
          const { bytesRead } = await file.read(data, length, data.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length !== stat.size) throw new Error('Invalid candidate file');
        const text = data.subarray(0, length).toString('utf8');
        if (!Buffer.from(text).equals(data.subarray(0, length))) throw new Error('Invalid candidate encoding');
        const envelope: unknown = JSON.parse(text);
        if (!object(envelope) || !keys(envelope, ['payload', 'sha256']) || typeof envelope.payload !== 'string' || envelope.sha256 !== hash(envelope.payload)) throw new Error('Invalid candidate envelope');
        const payload: unknown = JSON.parse(envelope.payload);
        if (!object(payload) || !keys(payload, ['format', 'operationId', 'files']) || payload.format !== format || payload.operationId !== operationId || !Array.isArray(payload.files) || payload.files.length > 10_000) throw new Error('Invalid candidate payload');
        let decodedBytes = 0;
        const files: SnapshotFile[] = payload.files.map((f: unknown) => {
          if (!object(f) || !keys(f, ['path', 'executable', 'content']) || typeof f.path !== 'string' || typeof f.executable !== 'boolean' || typeof f.content !== 'string' || f.content.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(f.content)) throw new Error('Invalid candidate file');
          // Bound decoded allocations before constructing the Snapshot's own copy.
          const padding = f.content.endsWith('==') ? 2 : f.content.endsWith('=') ? 1 : 0;
          decodedBytes += f.content.length / 4 * 3 - padding;
          if (decodedBytes > 64 * 1024 * 1024) throw new Error('Candidate too large');
          const content = Buffer.from(f.content, 'base64');
          if (content.toString('base64') !== f.content) throw new Error('Invalid candidate encoding');
          return { path: f.path, executable: f.executable, content };
        });
        return new Snapshot(files, expectedDigest);
      } catch { throw new Error('Corrupt or unauthorized candidate'); } finally { await file.close(); }
    } finally { await dir.close(); }
  }
}
