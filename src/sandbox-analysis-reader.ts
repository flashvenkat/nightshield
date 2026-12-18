import type { LatestAnalysisReader } from './sonar-analysis-provenance.js';

const PROJECT = 'flashvenkat_nightshield-sandbox';
const BRANCH = 'main';
const URL = 'https://sonarcloud.io/api/project_analyses/search?project=flashvenkat_nightshield-sandbox&branch=main&ps=100';
const MAX_BYTES = 256_000;
const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Read the public sandbox's main analysis history only. Transport authentication is
 * limited to the platform's TLS/DNS; the source may change or roll back. This is
 * not permission to act or evidence of worker readiness. The request carries no
 * authentication. Aborting a timeout cannot undo receipt by the server.
 *
 * An injected fetch is a trusted test seam, not a security boundary. Construction
 * performs no I/O. The timeout covers both fetch and streaming, even for a seam
 * that ignores abort or cancellation.
 */
export class SandboxAnalysisReader implements LatestAnalysisReader {
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: { fetch?: typeof fetch; timeoutMs?: number } = {}) {
    this.fetcher = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (typeof this.fetcher !== 'function' || !Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > DEFAULT_TIMEOUT_MS) {
      throw new Error('Invalid sandbox analysis reader configuration');
    }
  }

  async read(project: string, branch: string, signal?: AbortSignal): Promise<unknown> {
    if (project !== PROJECT || branch !== BRANCH || (signal !== undefined && !(signal instanceof AbortSignal)) || signal?.aborted) throw new Error('Sandbox analysis read failed');
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const cancel = () => {
      controller.abort();
      if (reader) {
        try { void reader.cancel().catch(() => {}); } catch { /* best effort */ }
      }
    };
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { cancel(); reject(new Error()); }, this.timeoutMs);
      });
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => { cancel(); reject(new Error()); };
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
      const operation = (async () => {
        if (controller.signal.aborted) throw new Error();
        const response = await this.fetcher(URL, {
          method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: controller.signal,
        });
        if (controller.signal.aborted || response.status !== 200 || response.redirected || response.url !== URL) throw new Error();
        if (!/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')) throw new Error();
        const length = response.headers.get('content-length');
        if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) throw new Error();
        if (!response.body) throw new Error();
        reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8', { fatal: true });
        const parts: string[] = [];
        let bytes = 0;
        for (;;) {
          const chunk = await reader.read();
          if (controller.signal.aborted) throw new Error();
          if (chunk.done) break;
          if (!(chunk.value instanceof Uint8Array)) throw new Error();
          bytes += chunk.value.byteLength;
          if (bytes > MAX_BYTES) throw new Error();
          parts.push(decoder.decode(chunk.value, { stream: true }));
        }
        parts.push(decoder.decode());
        return JSON.parse(parts.join('')) as unknown;
      })();
      return await Promise.race([operation, timeout, aborted]);
    } catch {
      cancel();
      throw new Error('Sandbox analysis read failed');
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }
}
