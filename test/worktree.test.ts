import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorktree } from '../src/worktree.js';

const temporary: string[] = [];
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'nightshield-test-'));
  temporary.push(dir);
  const repo = join(dir, 'repo'); const parent = join(dir, 'worktrees');
  mkdirSync(repo); mkdirSync(parent);
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repo, 'file'), 'original');
  git(repo, 'add', 'file'); git(repo, 'commit', '-qm', 'base');
  return { dir, repo, parent, sha: git(repo, 'rev-parse', 'HEAD') };
}
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('isolated worktrees', () => {
  it('creates unique detached worktrees and removes clean ones without changing the source', () => {
    const { repo, parent, sha } = setup();
    const a = createWorktree(repo, parent, sha); const b = createWorktree(repo, parent, sha);
    expect(a.path).not.toBe(b.path);
    expect(git(a.path, 'rev-parse', 'HEAD')).toBe(sha);
    expect(() => git(a.path, 'symbolic-ref', '-q', 'HEAD')).toThrow();
    expect(readFileSync(join(a.path, 'file'), 'utf8')).toBe('original');
    a.cleanup(); a.cleanup(); b.cleanup();
    expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(sha);
  });
  it('rejects stale and abbreviated commits and dirty repositories', () => {
    const { repo, parent, sha } = setup();
    expect(() => createWorktree(repo, parent, sha.slice(0, 8))).toThrow();
    expect(() => createWorktree(repo, parent, '0'.repeat(sha.length))).toThrow(/Stale/);
    writeFileSync(join(repo, 'file'), 'changed');
    expect(() => createWorktree(repo, parent, sha)).toThrow(/dirty/);
    git(repo, 'checkout', '--', 'file');
    writeFileSync(join(repo, 'untracked'), 'data');
    expect(() => createWorktree(repo, parent, sha)).toThrow(/dirty/);
  });
  it('rejects overlapping and symlinked parent paths', () => {
    const { dir, repo, parent, sha } = setup();
    const link = join(dir, 'link'); symlinkSync(parent, link);
    expect(() => createWorktree(repo, link, sha)).toThrow(/Symlink/);
    expect(() => createWorktree(repo, repo, sha)).toThrow(/overlaps/);
    expect(() => createWorktree(repo, dir, sha)).toThrow(/overlaps/);
  });
  it('preserves tracked, untracked, and ignored worktree changes on cleanup', () => {
    const { repo, parent, sha } = setup();
    const tree = createWorktree(repo, parent, sha);
    writeFileSync(join(tree.path, 'file'), 'changed');
    expect(() => tree.cleanup()).toThrow(/dirty/);
    expect(readFileSync(join(tree.path, 'file'), 'utf8')).toBe('changed');
    git(tree.path, 'checkout', '--', 'file');
    writeFileSync(join(tree.path, 'extra'), 'untracked');
    expect(() => tree.cleanup()).toThrow(/dirty/);
    rmSync(join(tree.path, 'extra'));
    writeFileSync(join(tree.path, '.gitignore'), 'ignored\n');
    writeFileSync(join(tree.path, 'ignored'), 'ignored data');
    rmSync(join(tree.path, '.gitignore'));
    git(repo, 'config', 'core.excludesFile', join(parent, 'excludes'));
    writeFileSync(join(parent, 'excludes'), 'ignored\n');
    expect(() => tree.cleanup()).toThrow(/dirty/);
    rmSync(join(tree.path, 'ignored')); tree.cleanup();
  });
  it('refuses cleanup after HEAD changes', () => {
    const { repo, parent, sha } = setup(); const tree = createWorktree(repo, parent, sha);
    writeFileSync(join(tree.path, 'file'), 'new commit');
    git(tree.path, 'add', 'file'); git(tree.path, 'commit', '-qm', 'new');
    expect(() => tree.cleanup()).toThrow(/identity/);
    expect(readFileSync(join(tree.path, 'file'), 'utf8')).toBe('new commit');
  });
});
