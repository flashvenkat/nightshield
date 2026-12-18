import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectDockerFence } from '../src/docker-fence-inspection.js';

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'ns-fence-inspect-'));
  roots.push(root);
  const fence = join(root, 'nightshield-docker.fence');
  return { root, fence, marker: join(fence, 'container') };
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

describe('read-only Docker fence observations', () => {
  it('reports absence without claiming it is safe to retry', async () => {
    const { root } = await fixture();
    expect(await inspectDockerFence(root)).toEqual({ state: 'absent' });
    expect(await readdir(root)).toEqual([]);
  });

  it('reads a valid marker without modifying it or removing the fence', async () => {
    const { root, fence, marker } = await fixture();
    const name = `nightshield-${'a'.repeat(32)}`;
    await mkdir(fence, { mode: 0o700 });
    await writeFile(marker, `${name}\n`, { mode: 0o600 });
    expect(await inspectDockerFence(root)).toEqual({ state: 'marker', containerName: name });
    expect(await readFile(marker, 'utf8')).toBe(`${name}\n`);
    expect(await readdir(root)).toEqual(['nightshield-docker.fence']);
  });

  it('treats missing, partial, oversized, non-ASCII and wrong-mode markers as ambiguous', async () => {
    const { root, fence, marker } = await fixture();
    await mkdir(fence, { mode: 0o700 });
    expect(await inspectDockerFence(root)).toEqual({ state: 'incomplete-or-invalid' });
    for (const bytes of [Buffer.from('nightshield-'), Buffer.alloc(46, 97), Buffer.concat([Buffer.from([0xee]), Buffer.from(`ightshield-${'a'.repeat(32)}\n`)])]) {
      await writeFile(marker, bytes, { mode: 0o600 });
      expect(await inspectDockerFence(root)).toEqual({ state: 'incomplete-or-invalid' });
    }
    await writeFile(marker, `nightshield-${'a'.repeat(32)}\n`);
    await chmod(marker, 0o644);
    expect(await inspectDockerFence(root)).toEqual({ state: 'incomplete-or-invalid' });
    expect(await readdir(root)).toEqual(['nightshield-docker.fence']);
  });

  it('does not follow a symlink in place of the fence or marker', async () => {
    const { root, fence, marker } = await fixture();
    await symlink(root, fence);
    expect(await inspectDockerFence(root)).toEqual({ state: 'incomplete-or-invalid' });
    await rm(fence);
    await mkdir(fence, { mode: 0o700 });
    await symlink('/dev/null', marker);
    expect(await inspectDockerFence(root)).toEqual({ state: 'incomplete-or-invalid' });
    expect(await readdir(fence)).toEqual(['container']);
  });

  it('rejects untrusted or non-private root paths', async () => {
    const { root } = await fixture();
    await expect(inspectDockerFence('relative')).rejects.toThrow();
    await chmod(root, 0o755);
    await expect(inspectDockerFence(root)).rejects.toThrow('private');
  });
});
