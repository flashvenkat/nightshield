import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const STATE_DIR = 'nightshield-request-budget';
const STATE_FILE = 'state';
const TEMP_FILE = 'pending';
const MAX_BYTES = 128;

/**
 * A lifetime request count, not a billing limit. Constructing does not reserve a
 * request: the first consume pins the maximum on disk. Call consume inside
 * DurableProviderStop.send's callback immediately before fetch. Every process
 * using this budget MUST use the same stop directory/fence; consume itself has
 * no lock. Any exception must escape the callback so the fence is retained.
 *
 * The directory and its ancestors must not be renamed or modified by another
 * actor. As with the stop fence, the owner and filesystem are trusted: deletion
 * or rollback of the entire budget directory cannot be detected locally.
 */
export class DurableRequestBudget {
  readonly #root: string;
  readonly #max: number;
  readonly #rootIdentity: { dev: number; ino: number };

  constructor(directory: string, max: number) {
    if (!Number.isSafeInteger(max) || max <= 0) throw new Error('A positive safe integer request maximum is required');
    if (!isAbsolute(directory)) throw new Error('Private budget directory required');
    const stat = this.#privateDirectory(directory);
    this.#root = directory;
    this.#rootIdentity = { dev: stat.dev, ino: stat.ino };
    this.#max = max;
  }

  #privateDirectory(path: string) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o7777) !== 0o700 ||
        typeof process.getuid !== 'function' || stat.uid !== process.getuid()) throw new Error('Private budget directory required');
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('Budget directory changed');
      return opened;
    } finally { closeSync(fd); }
  }

  #syncDirectory(path: string): void {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  consume(): void {
    // Do not include filesystem paths or underlying error messages in errors.
    try { this.#consume(); } catch { throw new Error('Request budget unavailable or exhausted; reconciliation required'); }
  }

  #consume(): void {
    const root = this.#privateDirectory(this.#root);
    if (root.dev !== this.#rootIdentity.dev || root.ino !== this.#rootIdentity.ino) throw new Error('Root changed');
    const dir = join(this.#root, STATE_DIR);
    let created = false;
    try { mkdirSync(dir, { mode: 0o700 }); created = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    this.#privateDirectory(dir);
    if (created) this.#syncDirectory(this.#root);

    const state = join(dir, STATE_FILE);
    const pending = join(dir, TEMP_FILE);
    let count = 0;
    if (!created) {
      // A pending file signals an interrupted or ambiguous update; never recover
      // automatically, even if the old state looks valid.
      try { lstatSync(pending); throw new Error('Pending budget update'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const fd = openSync(state, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 ||
            stat.uid !== process.getuid!() || stat.size <= 0 || stat.size > MAX_BYTES) throw new Error('Invalid budget state');
        const data = readFileSync(fd);
        if (data.length !== stat.size) throw new Error('Budget state changed');
        const text = data.toString('utf8');
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Invalid budget state');
        const value = parsed as { max?: unknown; count?: unknown };
        if (!Number.isSafeInteger(value.max) || !Number.isSafeInteger(value.count) ||
            (value.max as number) <= 0 || (value.count as number) < 1 || (value.count as number) > (value.max as number) ||
            text !== JSON.stringify({ max: value.max, count: value.count }) || value.max !== this.#max) throw new Error('Invalid budget state');
        count = value.count as number;
      } finally { closeSync(fd); }
    }
    if (count >= this.#max) throw new Error('Budget exhausted');
    const data = JSON.stringify({ max: this.#max, count: count + 1 });
    const fd = openSync(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(pending, state);
    this.#syncDirectory(dir);
  }
}
