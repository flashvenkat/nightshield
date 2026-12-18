import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

export type DockerFenceObservation =
  | { state: 'absent' }
  | { state: 'marker'; containerName: string }
  | { state: 'incomplete-or-invalid' };

/**
 * Read-only observation of the shared Docker fence, not a lock or recovery protocol.
 * All ancestors and the private root must be trusted and protected from replacement
 * by other same-UID processes. Linux /proc/self/fd must be available. The marker
 * can be observed while another process is writing or removing it; even an absent
 * fence or absent container is not proof of quiescence, ownership, or safe retry.
 * Never removes a fence, contacts Docker, or grants permission to resume a worker.
 */
export async function inspectDockerFence(root: string): Promise<DockerFenceObservation> {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function' ||
      typeof root !== 'string' || !isAbsolute(root) || resolve(root) !== root) {
    throw new Error('Trusted private Linux fence directory required');
  }
  const uid = process.getuid();
  let rootFd: FileHandle | undefined;
  let fenceFd: FileHandle | undefined;
  let markerFd: FileHandle | undefined;
  try {
    rootFd = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const rootStat = await rootFd.stat();
    if (!rootStat.isDirectory() || rootStat.uid !== uid || (rootStat.mode & 0o7777) !== 0o700) {
      throw new Error('Trusted private fence directory required');
    }
    try {
      fenceFd = await open(`/proc/self/fd/${rootFd.fd}/nightshield-docker.fence`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
      return { state: 'incomplete-or-invalid' };
    }
    const fenceStat = await fenceFd.stat();
    if (!fenceStat.isDirectory() || fenceStat.uid !== uid || (fenceStat.mode & 0o7777) !== 0o700) return { state: 'incomplete-or-invalid' };
    try {
      markerFd = await open(`/proc/self/fd/${fenceFd.fd}/container`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await markerFd.stat();
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600 || stat.size !== 45) return { state: 'incomplete-or-invalid' };
      const buffer = Buffer.alloc(46);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await markerFd.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== 45 || buffer.subarray(0, offset).some(byte => byte > 0x7f) ||
          !/^nightshield-[a-f0-9]{32}\n$/.test(buffer.subarray(0, offset).toString('ascii'))) return { state: 'incomplete-or-invalid' };
      return { state: 'marker', containerName: buffer.subarray(0, offset - 1).toString('ascii') };
    } catch {
      return { state: 'incomplete-or-invalid' };
    }
  } finally {
    await markerFd?.close();
    await fenceFd?.close();
    await rootFd?.close();
  }
}
