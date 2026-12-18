import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Snapshot, type SnapshotFile } from './snapshot.js';
import { checkDiff } from './engineer.js';

const GIT = '/usr/bin/git';
const LIMIT = 1_000_000;
const TEST_TIMEOUT_MS = 120_000;

/** The implementation must run the command in an isolated copy, never on the host.
 * It must enforce the timeout, prevent network access and provide no host secrets.
 * The copy must contain exactly the verified repository state. This interface is a
 * trust boundary, not a sandbox implementation.
 */
export interface IsolatedTestRunner {
  run(request: Readonly<{
    snapshot: Snapshot;
    timeoutMs: number;
  }>): Promise<{ exitCode: number | null; timedOut: boolean }>;
}

function git(repository: string, args: string[]): string {
  try {
    return execFileSync(GIT, ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', ...args], {
      cwd: repository, encoding: 'utf8', timeout: 10_000, maxBuffer: LIMIT,
      env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    throw new Error('Git verification failed');
  }
}

function paths(output: string): string[] {
  if (!output) return [];
  if (!output.endsWith('\0')) throw new Error('Invalid Git output');
  return output.slice(0, -1).split('\0');
}

/** Inspect both index and worktree independently, including changes that cancel out.
 * This is a conservative precheck, not a complete secret or suppression scanner.
 */
export function verifyDiff(repository: string, allowedPath: string): string {
  const root = git(repository, ['rev-parse', '--show-toplevel']).trim();
  if (realpathSync(root) !== realpathSync(repository)) throw new Error('Repository root required');
  // Git diff can invoke configured clean filters. Never run repository commands.
  if (/(?:^|\0)filter\./i.test(git(repository, ['config', '--list', '--null']))) {
    throw new Error('Git filters are unsupported');
  }
  // Ensure a baseline exists; an unborn repository cannot be safely compared.
  git(repository, ['rev-parse', '--verify', 'HEAD^{commit}']);
  // Index flags can hide worktree edits from git diff; reject rather than trust them.
  const tracked = paths(git(repository, ['ls-files', '-v', '-z']));
  if (tracked.some((entry) => !entry.startsWith('H '))) throw new Error('Unsupported index flags');
  const untracked = paths(git(repository, ['ls-files', '--others', '-z']));
  if (untracked.length) throw new Error('Untracked files');
  const common = ['--no-ext-diff', '--no-textconv', '--no-renames'];
  const cachedPaths = paths(git(repository, ['diff', ...common, '--cached', '--name-only', '-z', 'HEAD', '--']));
  const worktreePaths = paths(git(repository, ['diff', ...common, '--name-only', '-z', '--']));
  const changed = new Set([...cachedPaths, ...worktreePaths]);
  if (changed.size !== 1 || !changed.has(allowedPath)) throw new Error('Unauthorized changed files');
  const fingerprint = createHash('sha256');
  for (const [args, names] of [
    [['diff', ...common, '--cached', '--binary', 'HEAD', '--'], cachedPaths],
    [['diff', ...common, '--binary', '--'], worktreePaths],
  ] as const) {
    if (!names.length) continue;
    const diff = git(repository, [...args]);
    fingerprint.update(JSON.stringify({ args, diff }));
    checkDiff(allowedPath, names, diff);
    if (/^(?:old mode|new mode|similarity index|index [^\n]* 120000)/m.test(diff)) throw new Error('Unsupported file mode');
    const additions = diff.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).join('\n');
    checkTestSuppression(additions);
  }
  return fingerprint.digest('hex');
}

function checkTestSuppression(additions: string): void {
  if (/\b(?:it|test|describe)\s*\.\s*(?:skip|todo|only)\b|\b(?:x(?:it|test|describe)|f(?:it|test|describe))\s*\(|\b(?:istanbul ignore|c8 ignore|v8 ignore|vitest\.skip|jest\.skip)\b/i.test(additions)) throw new Error('Test suppression');
}

/** Independently compare captured bytes with the immutable Git commit tree. */
export function validateSnapshotAgainstCommit(repository: string, allowedPath: string, snapshot: Snapshot, commit: string): void {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error('Invalid baseline commit');
  const entries = paths(git(repository, ['ls-tree', '-r', '-z', '--full-tree', commit]));
  const baseline = new Map<string, { mode: string; object: string }>();
  for (const entry of entries) {
    const match = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/s.exec(entry);
    if (!match || baseline.has(match[3])) throw new Error('Unsupported baseline tree');
    baseline.set(match[3], { mode: match[1], object: match[2] });
  }
  const files = snapshot.files();
  if (files.length !== baseline.size) throw new Error('Snapshot differs from baseline tree');
  let candidate: { original: Buffer; current: Buffer } | undefined;
  for (const file of files) {
    const entry = baseline.get(file.path);
    if (!entry || (entry.mode === '100755') !== file.executable) throw new Error('Snapshot differs from baseline tree');
    const content = Buffer.from(file.content);
    const algorithm = entry.object.length === 40 ? 'sha1' : 'sha256';
    const object = createHash(algorithm).update(`blob ${content.length}\0`).update(content).digest('hex');
    if (object === entry.object) continue;
    if (file.path !== allowedPath) throw new Error('Snapshot contains unauthorized changes');
    let original: Buffer;
    try {
      original = execFileSync(GIT, ['cat-file', 'blob', entry.object], {
        cwd: repository, timeout: 10_000, maxBuffer: LIMIT,
        env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch { throw new Error('Cannot read baseline blob'); }
    if (createHash(algorithm).update(`blob ${original.length}\0`).update(original).digest('hex') !== entry.object) throw new Error('Baseline blob integrity failure');
    candidate = { original, current: content };
  }
  if (!candidate) return;
  const directory = mkdtempSync(join(tmpdir(), 'nightshield-diff-'));
  try {
    const oldFile = join(directory, 'old');
    const newFile = join(directory, 'new');
    writeFileSync(oldFile, candidate.original, { mode: 0o600 });
    writeFileSync(newFile, candidate.current, { mode: 0o600 });
    let diff: string;
    try {
      diff = execFileSync('/usr/bin/diff', ['-u', '--', oldFile, newFile], { encoding: 'utf8', timeout: 10_000, maxBuffer: LIMIT, env: { LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      const failure = error as { status?: number; stdout?: string };
      if (failure.status !== 1 || typeof failure.stdout !== 'string') throw new Error('Snapshot diff failed');
      diff = failure.stdout;
    }
    checkDiff(allowedPath, [allowedPath], diff);
    checkTestSuppression(diff.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).join('\n'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

/**
 * Capture the tracked worktree after validating the candidate diff. This is a
 * conservative handoff, not an isolation boundary: it assumes no concurrent or
 * malicious repository/filesystem writer, trustworthy Git configuration and no
 * clean/smudge transformations. In particular, path components can be swapped
 * between lstat and open; before/after checks cannot rule out an ABA race.
 * Dependencies are not acquired or authenticated by this function.
 */
export function captureVerifiedSnapshot(repository: string, allowedPath: string): Snapshot {
  const root = realpathSync(repository);
  const state = () => ({
    diff: verifyDiff(root, allowedPath),
    head: git(root, ['rev-parse', '--verify', 'HEAD^{commit}']),
    index: git(root, ['ls-files', '--stage', '-z']),
  });
  const before = state();
  const entries = paths(before.index);
  if (entries.length > 10_000) throw new Error('Snapshot file limit exceeded');
  const files: SnapshotFile[] = [];
  let total = 0;
  for (const entry of entries) {
    const match = /^(100644|100755) [0-9a-f]+ 0\t(.+)$/s.exec(entry);
    if (!match) throw new Error('Unsupported index entry');
    const [, mode, path] = match;
    if (Buffer.byteLength(path) > 4096 || path.includes('\\') ||
        Buffer.from(path).toString('utf8') !== path ||
        path.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error('Invalid snapshot path');
    }
    const components = path.split('/');
    let current = root;
    for (const component of components.slice(0, -1)) {
      current = join(current, component);
      if (!lstatSync(current).isDirectory()) throw new Error('Unsafe snapshot directory');
    }
    const filename = join(current, components[components.length - 1]);
    const stat = lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || Boolean(stat.mode & 0o111) !== (mode === '100755')) {
      throw new Error('Unsafe snapshot file or mode');
    }
    const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino ||
          opened.size !== stat.size || opened.size > 64 * 1024 * 1024 - total) {
        throw new Error('Unsafe or oversized snapshot file');
      }
      const content = Buffer.alloc(opened.size);
      let offset = 0;
      while (offset < content.length) {
        const count = readSync(fd, content, offset, content.length - offset, null);
        if (!count) break;
        offset += count;
      }
      const after = fstatSync(fd);
      if (offset !== opened.size || after.size !== opened.size ||
          after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) {
        throw new Error('Snapshot file changed');
      }
      total += content.length;
      files.push({ path, executable: mode === '100755', content });
    } finally {
      closeSync(fd);
    }
  }
  const snapshot = Snapshot.fromUntrustedFiles(files);
  validateSnapshotAgainstCommit(root, allowedPath, snapshot, before.head.trim());
  if (JSON.stringify(state()) !== JSON.stringify(before)) throw new Error('Repository changed during snapshot');
  return snapshot;
}

/** Run only via an explicitly supplied isolation boundary. No default host runner exists. */
export async function verifyFunctionalTests(repository: string, allowedPath: string, expectedCommit: string, runner: IsolatedTestRunner): Promise<void> {
  if (!runner || typeof runner.run !== 'function') throw new Error('Isolated runner required');
  if (!/^[a-f0-9]{40}$/.test(expectedCommit)) throw new Error('Authorized baseline commit required');
  const root = realpathSync(repository);
  const currentCommit = () => git(root, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  if (currentCommit() !== expectedCommit) throw new Error('Stale baseline commit');
  const snapshot = captureVerifiedSnapshot(root, allowedPath);
  if (currentCommit() !== expectedCommit) throw new Error('Stale baseline commit');
  const result = await runner.run({ snapshot, timeoutMs: TEST_TIMEOUT_MS });
  if (!result || result.timedOut !== false || result.exitCode !== 0) throw new Error('Functional tests failed');
  if (currentCommit() !== expectedCommit || captureVerifiedSnapshot(root, allowedPath).digest !== snapshot.digest) throw new Error('Repository changed during testing');
}
