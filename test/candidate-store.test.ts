import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CandidateStore } from '../src/candidate-store.js';
import { Snapshot } from '../src/snapshot.js';

const dirs: string[] = [];
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'candidate-'));
  dirs.push(dir);
  return { dir, store: new CandidateStore(dir) };
}
const snapshot = () => Snapshot.fromUntrustedFiles([{ path: 'src/a', executable: true, content: Buffer.from([0, 255, 10]) }]);
const envelope = (payload: unknown) => {
  const text = JSON.stringify(payload);
  return JSON.stringify({ payload: text, sha256: createHash('sha256').update(text).digest('hex') });
};
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

describe('CandidateStore', () => {
  it('round trips only the independently authorized bytes, without applying them', async () => {
    const { dir, store } = await setup();
    const candidate = snapshot();
    expect(await store.load('run_1', candidate.digest)).toBeNull();
    await store.save('run_1', candidate, candidate.digest);
    const recovered = await store.load('run_1', candidate.digest);
    expect(recovered?.digest).toBe(candidate.digest);
    expect(recovered?.files()).toEqual(candidate.files());
    expect(await readdir(dir)).toEqual(['run_1.json']);
    await expect(store.load('run_1', '0'.repeat(64))).rejects.toThrow();
    await expect(store.save('run_2', candidate, '0'.repeat(64))).rejects.toThrow();
  });

  it('never overwrites, including concurrent writers', async () => {
    const { dir, store } = await setup();
    const candidate = snapshot();
    const results = await Promise.allSettled([store.save('run', candidate, candidate.digest), store.save('run', candidate, candidate.digest)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect((await store.load('run', candidate.digest))?.digest).toBe(candidate.digest);
    expect(await readdir(dir)).toEqual(['run.json']);
  });

  it('ignores orphaned temporary files and rejects partial or tampered committed files', async () => {
    const { dir, store } = await setup();
    const candidate = snapshot();
    await writeFile(join(dir, '.candidate-crashed.tmp'), '{', { mode: 0o600 });
    expect(await store.load('run', candidate.digest)).toBeNull();
    await writeFile(join(dir, 'run.json'), '{', { mode: 0o600 });
    await expect(store.load('run', candidate.digest)).rejects.toThrow('Corrupt');
    await expect(store.save('run', candidate, candidate.digest)).rejects.toThrow();
    await writeFile(join(dir, 'run.json'), JSON.stringify({ payload: '{}', sha256: '0'.repeat(64) }));
    await expect(store.load('run', candidate.digest)).rejects.toThrow('Corrupt');
  });

  it('rejects forged checksums with wrong operation, unsafe paths or noncanonical content', async () => {
    const { dir, store } = await setup();
    const candidate = snapshot();
    const path = join(dir, 'run.json');
    for (const payload of [
      { format: 'nightshield.candidate.v1', operationId: 'other', files: [] },
      { format: 'nightshield.candidate.v1', operationId: 'run', files: [{ path: '../x', executable: false, content: '' }] },
      { format: 'nightshield.candidate.v1', operationId: 'run', files: [{ path: 'x', executable: false, content: 'AB==' }] },
    ]) {
      await writeFile(path, envelope(payload), { mode: 0o600 });
      await expect(store.load('run', candidate.digest)).rejects.toThrow('Corrupt');
    }
  });

  it('rejects untrusted identifiers, permissions and symlinks', async () => {
    const { dir, store } = await setup();
    const candidate = snapshot();
    await expect(store.save('../escape', candidate, candidate.digest)).rejects.toThrow();
    await expect(store.load('run', 'bad')).rejects.toThrow();
    const outside = join(dir, 'outside');
    await writeFile(outside, 'untouched', { mode: 0o600 });
    await symlink(outside, join(dir, 'run.json'));
    await expect(store.load('run', candidate.digest)).rejects.toThrow();
    await expect(store.save('run', candidate, candidate.digest)).rejects.toThrow();
    expect(await readFile(outside, 'utf8')).toBe('untouched');
    await chmod(dir, 0o755);
    await expect(store.load('run', candidate.digest)).rejects.toThrow();
    await chmod(dir, 0o700);
  });
});
