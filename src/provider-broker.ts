import { DurableProviderStop } from './durable-provider-stop.js';

const MAX_PROMPT_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

/**
 * A trusted-process primitive, not a sandbox or an HTTP server. The credential,
 * construction, fetch implementation and this object must remain outside the
 * untrusted process. Only expose a separately authenticated, constrained IPC
 * operation if a launcher can actually enforce that boundary.
 *
 * Supports only non-streaming Gemini generateContent with a single text input.
 * Provider responses are returned as text, not interpreted as tool calls.
 */
export class ProviderBroker {
  #key: string;
  #url: string;
  #stop: DurableProviderStop;

  constructor(model: string, apiKey: string, fenceDirectory: string) {
    // The owner selected one model; a syntactically valid alternative is not authorized.
    if (model !== 'gemini-3.8-flash') {
      throw new Error('Invalid Gemini model');
    }
    // Reject whitespace, control characters and header syntax before fetch.
    if (typeof apiKey !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(apiKey)) {
      throw new Error('Invalid Gemini credential');
    }
    this.#stop = new DurableProviderStop(fenceDirectory);
    this.#key = apiKey;
    this.#url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  }

  async generate(prompt: string): Promise<string> {
    const result = await this.#stop.send(async () => {
      if (typeof prompt !== 'string' || Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
        throw new Error('Invalid prompt');
      }
      const response = await fetch(this.#url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': this.#key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }] }),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      // Do not expose provider error bodies, headers, redirect locations or URLs.
      if (!Number.isInteger(response.status) || response.status < 200 || response.status >= 300) {
        return { status: response.status, text: '' };
      }
      if (!response.body) throw new Error('Missing response body');
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_RESPONSE_BYTES) throw new Error('Response too large');
          chunks.push(value);
        }
      } finally {
        // Cancel an incomplete/oversized stream; don't mask the original error.
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      return { status: response.status, text: Buffer.concat(chunks).toString('utf8') };
    });
    return result.text;
  }
}
