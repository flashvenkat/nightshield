/**
 * Serial, one-shot-on-error guard for a future authenticated provider broker.
 * This guard does not provide network isolation, credential isolation, or billing proof.
 */
export class ProviderStop {
  #stopped = false;
  #tail: Promise<void> = Promise.resolve();

  /** Execute at most one request at a time; never retry an unsuccessful request. */
  async send<T extends { status: number }>(request: () => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      if (this.#stopped) throw new Error('Provider stopped');
      let result: T;
      let status: number;
      try {
        result = await request();
        status = result?.status;
      } catch {
        this.#stopped = true;
        throw new Error('Provider stopped after request failure');
      }
      if (!Number.isInteger(status) || status < 200 || status >= 300) {
        this.#stopped = true;
        throw new Error('Provider stopped after non-success response');
      }
      return result;
    } finally { release(); }
  }
}
