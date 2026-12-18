import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, statSync, type BigIntStats } from 'node:fs';

const LIMIT = 1024 * 1024;
const MAGIC = Buffer.from('NSEOUT01', 'ascii');
type Identity = ReturnType<typeof identity>;

function identity(s: BigIntStats): string {
  return `${s.dev}:${s.ino}:${s.uid}:${s.mode}:${s.nlink}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

/**
 * Read one untrusted candidate from a caller-owned, already opened read-only
 * Linux directory fd. expectedUid is the trusted host-mapped owner of the tree;
 * every directory and the file must have that owner and the root device.
 *
 * The caller must first establish Docker termination and exclusive control of
 * the volume, its mounts and the fd. fstat/namespace checks detect many races,
 * but cannot prove there was no concurrent writer, rename, mount or restoration
 * between checks. /proc must be the trusted kernel procfs. This does not validate
 * text, authorize a snapshot, apply a change, or establish readiness. The caller
 * retains ownership of rootFd. Failures never expose filesystem details.
 */
export function collectRetainedCandidate(rootFd: number, authorizedPath: string, expectedUid: number): Buffer {
  const opened: number[] = [];
  let result: Buffer | undefined;
  let failed = false;
  try {
    if (process.platform !== 'linux' || !Number.isSafeInteger(rootFd) || rootFd < 0 ||
        !Number.isSafeInteger(expectedUid) || expectedUid < 0 || typeof authorizedPath !== 'string' ||
        !/^src\/[A-Za-z0-9_./-]+\.ts$/.test(authorizedPath) || Buffer.byteLength(authorizedPath) > 100 ||
        authorizedPath.split('/').some(part => !part || part === '.' || part === '..')) throw 0;
    // fdinfo flags are octal Linux open flags; reject O_PATH and non-read-only fds.
    const info = readFileSync(`/proc/self/fdinfo/${rootFd}`, 'utf8');
    const flagsText = /^flags:\s*([0-7]+)\s*$/m.exec(info)?.[1];
    if (!flagsText) throw 0;
    const flags = Number.parseInt(flagsText, 8);
    if (!Number.isSafeInteger(flags) || (flags & 3) !== constants.O_RDONLY || (flags & 0o10000000) !== 0) throw 0;
    const root = fstatSync(rootFd, { bigint: true });
    const procRoot = statSync(`/proc/self/fd/${rootFd}`, { bigint: true });
    if (!root.isDirectory() || root.uid !== BigInt(expectedUid) || root.dev !== procRoot.dev || root.ino !== procRoot.ino) throw 0;
    const device = root.dev;
    const parts = authorizedPath.split('/');
    const links: Array<{ path: string; id: Identity }> = [];
    let dir = rootFd;
    for (const part of parts.slice(0, -1)) {
      const path = `/proc/self/fd/${dir}/${part}`;
      const before = lstatSync(path, { bigint: true });
      if (!before.isDirectory() || before.uid !== BigInt(expectedUid) || before.dev !== device) throw 0;
      const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      opened.push(fd);
      const after = fstatSync(fd, { bigint: true });
      if (!after.isDirectory() || identity(before) !== identity(after)) throw 0;
      links.push({ path, id: identity(after) });
      dir = fd;
    }
    const path = `/proc/self/fd/${dir}/${parts[parts.length - 1]}`;
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || before.uid !== BigInt(expectedUid) || before.dev !== device || before.nlink !== 1n || before.size > BigInt(LIMIT)) throw 0;
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    opened.push(file);
    const start = fstatSync(file, { bigint: true });
    if (!start.isFile() || identity(before) !== identity(start)) throw 0;
    const buffer = Buffer.alloc(LIMIT + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = readSync(file, buffer, used, buffer.length - used, null);
      if (!count) break;
      used += count;
    }
    const end = fstatSync(file, { bigint: true });
    if (used > LIMIT || BigInt(used) !== start.size || identity(start) !== identity(end) ||
        identity(end) !== identity(lstatSync(path, { bigint: true })) || identity(root) !== identity(fstatSync(rootFd, { bigint: true }))) throw 0;
    for (const link of links) if (identity(lstatSync(link.path, { bigint: true })) !== link.id) throw 0;
    result = Buffer.from(buffer.subarray(0, used));
  } catch { failed = true; }
  finally {
    for (const fd of opened.reverse()) try { closeSync(fd); } catch { failed = true; }
  }
  if (failed || !result) throw new Error('Retained candidate collection failed');
  return result;
}

/** Encode collected bytes in Docker worker v1 stdout format; not an authorization. */
export function collectRetainedCandidateFrame(rootFd: number, authorizedPath: string, expectedUid: number): Buffer {
  const candidate = collectRetainedCandidate(rootFd, authorizedPath, expectedUid);
  const header = Buffer.alloc(12);
  MAGIC.copy(header);
  header.writeUInt32BE(candidate.length, 8);
  return Buffer.concat([header, candidate]);
}
