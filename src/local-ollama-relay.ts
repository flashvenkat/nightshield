import { request } from 'node:http';
import { prepareLocalOllamaRequest } from './ollama-request-policy.js';

const RESPONSE_LIMIT = 1024 * 1024;
const TIMEOUT_MS = 60_000;

/**
 * Bounded loopback transport, not a server, isolation boundary, or launcher.
 * The trusted caller must ensure that the selected loopback port belongs to its
 * isolated Ollama instance, that the instance has no external network access,
 * and that access to this object is restricted. No live inference is authorized
 * by constructing or using this primitive. A fresh object has a finite request
 * budget; it is not durable across process restarts.
 */
export class LocalOllamaRelay {
  readonly #port: number;
  #remaining: number;
  #active = false;

  constructor(port: number, maxRequests: number) {
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535 ||
        !Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 100) {
      throw new Error('Invalid local relay configuration');
    }
    this.#port = port;
    this.#remaining = maxRequests;
  }

  async relay(method: string, path: string, body: Buffer): Promise<Buffer> {
    const normalized = prepareLocalOllamaRequest(method, path, body);
    if (this.#active || this.#remaining === 0) throw new Error('Local relay unavailable');
    this.#active = true;
    this.#remaining--;
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout>;
        const fail = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          upstream.destroy();
          reject(new Error('Local relay request failed'));
        };
        const upstream = request({
          host: '127.0.0.1', port: this.#port, method: 'POST', path,
          agent: false, headers: { 'content-type': 'application/json', 'content-length': String(normalized.length), connection: 'close' },
        }, response => {
          if (response.statusCode !== 200) { response.destroy(); fail(); return; }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > RESPONSE_LIMIT) { response.destroy(); fail(); return; }
            chunks.push(chunk);
          });
          response.on('error', fail);
          response.on('aborted', fail);
          response.on('end', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(Buffer.concat(chunks, size));
          });
        });
        upstream.on('error', fail);
        timer = setTimeout(fail, TIMEOUT_MS);
        upstream.end(normalized);
      });
    } finally {
      this.#active = false;
    }
  }
}
