import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { isAbsolute, join, parse, relative, resolve } from 'node:path';

/** A worktree isolates Git state, not code execution or filesystem access. */
export interface IsolatedWorktree {
  readonly path: string;
  readonly baseSha: string;
  cleanup(): void;
}

function git(cwd: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function canonicalDirectory(path: string): string {
  const absolute = resolve(path);
  // Reject symlinks in every component, rather than silently redirecting the target.
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split('/').filter(Boolean)) {
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink()) throw new Error('Symlink in directory path');
  }
  if (!lstatSync(absolute).isDirectory() || realpathSync(absolute) !== absolute) throw new Error('Invalid directory');
  return absolute;
}

function contains(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && rel !== '..' && !isAbsolute(rel));
}

/** Create a unique detached worktree at the exact current commit of a clean repository.
 * Both directories must already exist and contain no symlink path components.
 * Callers must exclusively control the parent directory throughout the lifecycle.
 */
export function createWorktree(repository: string, parent: string, baseSha: string): IsolatedWorktree {
  const repo = canonicalDirectory(repository);
  const root = canonicalDirectory(parent);
  const top = canonicalDirectory(git(repo, 'rev-parse', '--show-toplevel'));
  const common = realpathSync(resolve(repo, git(repo, 'rev-parse', '--git-common-dir')));
  if (contains(top, root) || contains(root, top) || contains(common, root) || contains(root, common)) throw new Error('Worktree parent overlaps repository');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseSha)) throw new Error('Expected a full lowercase base SHA');
  if (git(repo, 'rev-parse', '--verify', 'HEAD^{commit}') !== baseSha) throw new Error('Stale base SHA');
  if (git(repo, 'status', '--porcelain=v1', '--untracked-files=all')) throw new Error('Repository is dirty');
  const path = mkdtempSync(join(root, 'nightshield-'));
  try {
    git(repo, 'worktree', 'add', '--detach', '--', path, baseSha);
  } catch (error) {
    // Only remove an empty reservation; never force-remove a partially created worktree.
    try { rmdirSync(path); } catch { /* preserve anything Git created */ }
    throw error;
  }
  let removed = false;
  return {
    path, baseSha,
    cleanup() {
      if (removed) return;
      if (canonicalDirectory(root) !== root || canonicalDirectory(path) !== path || !contains(root, path)) throw new Error('Worktree path changed');
      if (git(path, 'rev-parse', '--show-toplevel') !== path || git(path, 'rev-parse', '--verify', 'HEAD^{commit}') !== baseSha) throw new Error('Worktree identity changed');
      if (git(path, 'status', '--porcelain=v1', '--untracked-files=all', '--ignored')) throw new Error('Worktree is dirty');
      git(repo, 'worktree', 'remove', '--', path);
      removed = true;
    },
  };
}
