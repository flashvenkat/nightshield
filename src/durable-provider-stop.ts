import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, rmdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

/**
 * A single durable provider-request fence. The directory must be private,
 * durable, and shared across all processes using the provider account. A crash,
 * ambiguous result, quota response, or transport failure keeps the fence; only
 * an operator can reconcile it. This is not a billing or network control.
 */
export class DurableProviderStop {
  readonly #root: string;
  constructor(directory: string) {
    if (!isAbsolute(directory)) throw new Error('Private provider fence directory required');
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o7777) !== 0o700 ||
        typeof process.getuid !== 'function' || stat.uid !== process.getuid()) throw new Error('Private provider fence directory required');
    const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('Provider fence directory changed');
    } finally { closeSync(fd); }
    this.#root = directory;
  }

  #sync(): void {
    const fd = openSync(this.#root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  async send<T extends { status: number }>(request: () => Promise<T>): Promise<T> {
    const fence = join(this.#root, 'nightshield-provider.fence');
    try { mkdirSync(fence, { mode: 0o700 }); } catch { throw new Error('Provider stopped; reconciliation required'); }
    // Never send before the fence is durable, including when fsync fails.
    this.#sync();
    let response: T;
    let status: number;
    try {
      response = await request();
      status = response?.status;
    } catch { throw new Error('Provider stopped after request failure; reconciliation required'); }
    if (!Number.isInteger(status) || status < 200 || status >= 300) throw new Error('Provider stopped after non-success response; reconciliation required');
    // Only a fully successful response permits another request. A cleanup failure
    // keeps the operation failed; any surviving fence remains a hard stop.
    rmdirSync(fence);
    this.#sync();
    return response;
  }
}
