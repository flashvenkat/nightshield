import type { IssueSearch } from './sentinel.js';

const PROJECT = 'flashvenkat_nightshield-sandbox';
const BASE = 'https://sonarcloud.io/api/issues/search?componentKeys=flashvenkat_nightshield-sandbox&branch=main&issueStatuses=OPEN%2CCONFIRMED';
const MAX_BYTES = 256_000;
const TIMEOUT_MS = 10_000;

/** Fixed, public, read-only sandbox-main issue source. TLS/DNS and the public
 * server are trusted; it neither authenticates findings nor authorizes repairs.
 * Returned issue messages are untrusted data. No credential is supplied. */
export class SandboxIssueReader implements IssueSearch {
  constructor(private readonly signal?: AbortSignal) {
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new Error('Invalid issue reader');
  }

  async search(projectKey: string, pageIndex: number): Promise<unknown> {
    if (projectKey !== PROJECT || !Number.isInteger(pageIndex) || pageIndex < 1 || pageIndex > 20 || this.signal?.aborted) {
      throw new Error('Sandbox issue read failed');
    }
    const url = `${BASE}&p=${pageIndex}&ps=100`;
    const controller = new AbortController();
    let body: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const cancel = () => {
      controller.abort();
      if (body) { try { void body.cancel().catch(() => {}); } catch { /* best effort */ } }
    };
    try {
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { cancel(); reject(new Error()); }, TIMEOUT_MS); });
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => { cancel(); reject(new Error()); };
        this.signal?.addEventListener('abort', onAbort, { once: true });
        if (this.signal?.aborted) onAbort();
      });
      const operation = (async () => {
        if (controller.signal.aborted) throw new Error();
        const response = await fetch(url, { method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: controller.signal });
        if (controller.signal.aborted || response.status !== 200 || response.redirected || response.url !== url ||
            !/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '') || !response.body) throw new Error();
        const length = response.headers.get('content-length');
        if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) throw new Error();
        body = response.body.getReader();
        const decoder = new TextDecoder('utf-8', { fatal: true });
        const chunks: string[] = []; let size = 0;
        for (;;) {
          const part = await body.read();
          if (controller.signal.aborted) throw new Error();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > MAX_BYTES) throw new Error();
          chunks.push(decoder.decode(part.value, { stream: true }));
        }
        chunks.push(decoder.decode());
        const text = chunks.join('');
        JSON.parse(text);
        return { isError: false, content: [{ type: 'text', text }] };
      })();
      return await Promise.race([operation, timeout, aborted]);
    } catch { cancel(); throw new Error('Sandbox issue read failed'); }
    finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) this.signal?.removeEventListener('abort', onAbort);
    }
  }
}
