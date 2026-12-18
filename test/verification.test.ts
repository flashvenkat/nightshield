import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureVerifiedSnapshot, validateSnapshotAgainstCommit, verifyDiff, verifyFunctionalTests } from '../src/verification.js';
import { Snapshot } from '../src/snapshot.js';

const fixtures: string[] = [];
function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nightshield-verification-'));
  fixtures.push(dir);
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'src/a.ts'), 'export const value = 1;\n');
  writeFileSync(join(dir, 'test/a.test.ts'), 'test();\n');
  git('add', '.');
  git('commit', '-qm', 'baseline');
  writeFileSync(join(dir, 'src/a.ts'), 'export const value = 2;\n');
  return dir;
}
function git(dir: string, ...args: string[]): void {
  execFileSync('/usr/bin/git', args, { cwd: dir, stdio: 'ignore' });
}
function head(dir: string): string {
  return execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}
afterEach(() => { for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('repository snapshot handoff', () => {
  it('copies the verified tracked worktree, including staged and unstaged edits', () => {
    const dir = fixture();
    git(dir, 'add', 'src/a.ts');
    writeFileSync(join(dir, 'src/a.ts'), 'export const value = 3;\n');
    const snapshot = captureVerifiedSnapshot(dir, 'src/a.ts');
    writeFileSync(join(dir, 'src/a.ts'), 'changed later');
    expect(snapshot.files().map((file) => [file.path, Buffer.from(file.content).toString()])).toEqual([
      ['src/a.ts', 'export const value = 3;\n'], ['test/a.test.ts', 'test();\n'],
    ]);
    expect(snapshot.digest).toMatch(/^[a-f0-9]{64}$/);
  });
  it('validates the captured bytes independently against the baseline commit', () => {
    const dir = fixture();
    const head = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    const make = (source: string, test: string) => Snapshot.fromUntrustedFiles([
      { path: 'src/a.ts', executable: false, content: Buffer.from(source) },
      { path: 'test/a.test.ts', executable: false, content: Buffer.from(test) },
    ]);
    expect(() => validateSnapshotAgainstCommit(dir, 'src/a.ts', make('export const value = 2;\n', 'test();\n'), head)).not.toThrow();
    expect(() => validateSnapshotAgainstCommit(dir, 'src/a.ts', make('export const value = 2;\n', 'test.skip();\n'), head)).toThrow('unauthorized');
    expect(() => validateSnapshotAgainstCommit(dir, 'src/a.ts', make('// NOSONAR\n', 'test();\n'), head)).toThrow('Unsafe diff');
    expect(() => validateSnapshotAgainstCommit(dir, 'src/a.ts', make('test.skip();\n', 'test();\n'), head)).toThrow('Test suppression');
  });
  it('rejects a symlink in an otherwise unchanged tracked path', () => {
    const dir = fixture();
    rmSync(join(dir, 'test/a.test.ts'));
    symlinkSync('../src/a.ts', join(dir, 'test/a.test.ts'));
    expect(() => captureVerifiedSnapshot(dir, 'src/a.ts')).toThrow();
  });
  it('rejects ignored and untracked files', () => {
    const dir = fixture();
    writeFileSync(join(dir, 'extra'), 'untracked');
    expect(() => captureVerifiedSnapshot(dir, 'src/a.ts')).toThrow('Untracked');
  });
  it('rejects configured Git filters before inspecting diffs', () => {
    const dir = fixture();
    git(dir, 'config', 'filter.example.clean', 'false');
    expect(() => captureVerifiedSnapshot(dir, 'src/a.ts')).toThrow('filters');
  });
  it('rejects an index gitlink', () => {
    const dir = fixture();
    const head = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    git(dir, 'update-index', '--add', '--cacheinfo', `160000,${head},nested`);
    expect(() => captureVerifiedSnapshot(dir, 'src/a.ts')).toThrow();
  });
});

describe('independent verification', () => {
  it('accepts a single ordinary staged and unstaged source change', () => {
    const dir = fixture();
    git(dir, 'add', 'src/a.ts');
    writeFileSync(join(dir, 'src/a.ts'), 'export const value = 3;\n');
    expect(() => verifyDiff(dir, 'src/a.ts')).not.toThrow();
  });
  it('rejects test changes even when staged and subsequently reverted', () => {
    const dir = fixture();
    writeFileSync(join(dir, 'test/a.test.ts'), 'test.skip();\n');
    git(dir, 'add', 'test/a.test.ts');
    writeFileSync(join(dir, 'test/a.test.ts'), 'test();\n');
    expect(() => verifyDiff(dir, 'src/a.ts')).toThrow();
  });
  it('rejects untracked files, including test files', () => {
    const dir = fixture();
    writeFileSync(join(dir, 'test/new.test.ts'), 'test();\n');
    expect(() => verifyDiff(dir, 'src/a.ts')).toThrow('Untracked');
  });
  it.each(['// NOSONAR', 'test.skip("x", () => {});', '// istanbul ignore next'])('rejects suppression: %s', (line) => {
    const dir = fixture();
    writeFileSync(join(dir, 'src/a.ts'), `${line}\n`);
    expect(() => verifyDiff(dir, 'src/a.ts')).toThrow();
  });
  it('rejects ignored untracked files that could affect verification', () => {
    const dir = fixture();
    writeFileSync(join(dir, '.gitignore'), 'secret-cache\n');
    git(dir, 'add', '.gitignore');
    git(dir, 'commit', '-qm', 'ignore');
    writeFileSync(join(dir, 'secret-cache'), 'ignored');
    expect(() => verifyDiff(dir, 'src/a.ts')).toThrow('Untracked');
  });
  it('rejects changes to the candidate while tests run', async () => {
    const dir = fixture();
    const runner = { run: async () => { writeFileSync(join(dir, 'src/a.ts'), 'export const value = 3;\n'); return { exitCode: 0, timedOut: false }; } };
    await expect(verifyFunctionalTests(dir, 'src/a.ts', head(dir), runner)).rejects.toThrow('Repository changed');
  });
  it('passes only the captured verified snapshot and fixed timeout to the runner', async () => {
    const dir = fixture();
    const run = vi.fn().mockResolvedValue({ exitCode: 0, timedOut: false });
    await verifyFunctionalTests(dir, 'src/a.ts', head(dir), { run });
    expect(run).toHaveBeenCalledOnce();
    expect(Object.keys(run.mock.calls[0][0]).sort()).toEqual(['snapshot', 'timeoutMs']);
    expect(run.mock.calls[0][0].timeoutMs).toBe(120_000);
    expect(Buffer.from(run.mock.calls[0][0].snapshot.files().find((file: { path: string }) => file.path === 'src/a.ts').content).toString()).toBe('export const value = 2;\n');
  });
  it('rejects a baseline changed during testing', async () => {
    const dir = fixture();
    const expected = head(dir);
    const runner = { run: async () => { git(dir, 'add', 'src/a.ts'); git(dir, 'commit', '-qm', 'changed'); return { exitCode: 0, timedOut: false }; } };
    await expect(verifyFunctionalTests(dir, 'src/a.ts', expected, runner)).rejects.toThrow('Repository changed');
  });
  it('rejects a stale baseline before calling the runner', async () => {
    const dir = fixture();
    const run = vi.fn();
    await expect(verifyFunctionalTests(dir, 'src/a.ts', 'a'.repeat(40), { run })).rejects.toThrow('Stale baseline');
    expect(run).not.toHaveBeenCalled();
  });
  it.each([{ exitCode: 1, timedOut: false }, { exitCode: 0, timedOut: true }, { exitCode: null, timedOut: false }])('fails closed on runner failure', async (result) => {
    const dir = fixture();
    await expect(verifyFunctionalTests(dir, 'src/a.ts', head(dir), { run: async () => result })).rejects.toThrow();
  });
});
