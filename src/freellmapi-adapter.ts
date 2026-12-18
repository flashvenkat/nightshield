import { DurableProviderStop } from './durable-provider-stop.js';
import { DurableRequestBudget } from './durable-request-budget.js';

const CHAT_COMPLETIONS_PATH = '/v1/chat/completions';
const RESPONSES_PATH = '/v1/responses';
const AUTHORIZED_MODEL = 'auto:nightshield';
const DEFAULT_BASE_URL = 'http://127.0.0.1:31415/v1';
const REQUEST_LIMIT = 256 * 1024;
const RESPONSE_LIMIT = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 300_000;
const CREDENTIAL_PATTERN = /^[A-Za-z0-9._-]{1,512}$/;

export interface FreeLLMAPIResponse {
  status: number;
  contentType: string;
  body: Uint8Array;
  cooldownActive?: boolean;
  retryAfterMs?: number;
}

export interface FreeLLMAPIStats {
  requestsAttempted: number;
  requestsSucceeded: number;
  rateLimitedCount: number;
  payloadTooLargeCount: number;
  cooldownUntilMs: number;
}

export interface FreeLLMAPIAdapterOptions {
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  cooldownMs?: number;
  apiKey?: string;
  requireApiKey?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
}

function validateLoopbackBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid FreeLLMAPI base URL');
  }
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Paid or remote provider fallback is forbidden; http loopback required');
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost' && parsed.hostname !== '[::1]') {
    throw new Error('Paid or remote provider fallback is forbidden; loopback required');
  }
  let normalizedPath = parsed.pathname;
  while (normalizedPath.endsWith('/')) {
    normalizedPath = normalizedPath.slice(0, -1);
  }
  if (normalizedPath !== '' && normalizedPath !== '/v1') {
    throw new Error('Invalid FreeLLMAPI base path');
  }
  return `${parsed.origin}/v1`;
}

function resolveApiKey(options?: FreeLLMAPIAdapterOptions): string | undefined {
  const env = options?.env ?? process.env;
  const raw = options?.apiKey ?? env.NIGHTSHIELD_FREELLMAPI_API_KEY ?? env.FREELLMAPI_API_KEY;
  if (raw === undefined || raw === '') {
    if (options?.requireApiKey) {
      throw new Error('FreeLLMAPI credential required');
    }
    return undefined;
  }
  if (typeof raw !== 'string' || !CREDENTIAL_PATTERN.test(raw)) {
    throw new Error('Invalid FreeLLMAPI credential');
  }
  return raw;
}

function parseRetryAfterMs(headerValue: string | null, fallbackMs: number): number {
  if (!headerValue) return fallbackMs;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isSafeInteger(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_COOLDOWN_MS);
    }
  }
  return fallbackMs;
}

function validateRequestPayload(body: Uint8Array, expectedModel: string, path: string): void {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    throw new Error('Invalid UTF-8 in relay request body');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Invalid JSON in relay request body');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Relay request body must be a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  if (record.model !== undefined && record.model !== expectedModel) {
    throw new Error('Unauthorized model route; paid fallback forbidden');
  }
  if (path === RESPONSES_PATH || path === '/responses') {
    if (record.input === undefined && (!Array.isArray(record.messages) || record.messages.length === 0)) {
      throw new Error('Relay responses request must include input or messages');
    }
    return;
  }
  if (!Array.isArray(record.messages) || record.messages.length === 0) {
    throw new Error('Relay request must include non-empty messages');
  }
}

export class FreeLLMAPIAdapter {
  readonly #baseUrl: string;
  readonly #model: string;
  readonly #stop: DurableProviderStop;
  readonly #budget: DurableRequestBudget;
  readonly #timeoutMs: number;
  readonly #cooldownMs: number;
  readonly #apiKey: string | undefined;
  readonly #now: () => number;
  #cooldownUntilMs = 0;
  #requestsAttempted = 0;
  #requestsSucceeded = 0;
  #rateLimitedCount = 0;
  #payloadTooLargeCount = 0;

  constructor(
    fenceDirectory: string,
    maxRequests: number,
    options?: FreeLLMAPIAdapterOptions
  ) {
    this.#baseUrl = validateLoopbackBaseUrl(options?.baseUrl ?? DEFAULT_BASE_URL);
    const model = options?.model ?? AUTHORIZED_MODEL;
    if (model !== AUTHORIZED_MODEL) {
      throw new Error('Unauthorized model route; only auto:nightshield is permitted');
    }
    this.#model = model;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
      throw new Error('Invalid FreeLLMAPI timeout');
    }
    this.#timeoutMs = timeoutMs;
    const cooldownMs = options?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > MAX_COOLDOWN_MS) {
      throw new Error('Invalid FreeLLMAPI cooldown');
    }
    this.#cooldownMs = cooldownMs;
    this.#apiKey = resolveApiKey(options);
    this.#now = options?.now ?? Date.now;

    try {
      this.#stop = new DurableProviderStop(fenceDirectory);
      this.#budget = new DurableRequestBudget(fenceDirectory, maxRequests);
    } catch {
      throw new Error('Invalid provider fence or request budget');
    }
  }

  get baseUrl(): string {
    return this.#baseUrl;
  }

  get model(): string {
    return this.#model;
  }

  get cooldownRemainingMs(): number {
    return Math.max(0, this.#cooldownUntilMs - this.#now());
  }

  get stats(): FreeLLMAPIStats {
    return {
      requestsAttempted: this.#requestsAttempted,
      requestsSucceeded: this.#requestsSucceeded,
      rateLimitedCount: this.#rateLimitedCount,
      payloadTooLargeCount: this.#payloadTooLargeCount,
      cooldownUntilMs: this.#cooldownUntilMs,
    };
  }

  async relay(method: string, path: string, body: Uint8Array, signal?: AbortSignal): Promise<FreeLLMAPIResponse> {
    const normalizedEndpoint =
      path === CHAT_COMPLETIONS_PATH || path === '/chat/completions'
        ? '/chat/completions'
        : path === RESPONSES_PATH || path === '/responses'
          ? '/responses'
          : undefined;
    if (method !== 'POST' || !normalizedEndpoint) {
      throw new Error('Invalid relay path or method');
    }
    if (!(body instanceof Uint8Array) || body.byteLength === 0) {
      throw new Error('Invalid relay request body');
    }
    if (body.byteLength > REQUEST_LIMIT) {
      this.#payloadTooLargeCount++;
      return {
        status: 413,
        contentType: 'application/json',
        body: new TextEncoder().encode(JSON.stringify({ error: 'Payload too large' })),
      };
    }
    validateRequestPayload(body, this.#model, path);

    if (signal?.aborted) {
      throw new Error('FreeLLMAPI request aborted');
    }

    const remainingCooldown = this.cooldownRemainingMs;
    if (remainingCooldown > 0) {
      return {
        status: 429,
        contentType: 'application/json',
        body: new TextEncoder().encode(JSON.stringify({ error: 'Provider in cooldown', retryAfterMs: remainingCooldown })),
        cooldownActive: true,
        retryAfterMs: remainingCooldown,
      };
    }

    const reqBytes = Uint8Array.from(body);

    const result = await this.#stop.send(async () => {
      this.#budget.consume();
      this.#requestsAttempted++;

      const controller = new AbortController();
      let timedOut = false;

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.#timeoutMs);

      const onExternalAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      try {
        const destUrl = `${this.#baseUrl}${normalizedEndpoint}`;
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          'accept': 'application/json, text/event-stream',
        };
        if (this.#apiKey) {
          headers['authorization'] = `Bearer ${this.#apiKey}`;
        }

        const response = await fetch(destUrl, {
          method: 'POST',
          headers,
          body: reqBytes,
          redirect: 'error',
          signal: controller.signal,
        });

        const status = response.status;
        const contentType = response.headers.get('content-type') || 'application/json';

        if (status === 429) {
          this.#rateLimitedCount++;
          const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), this.#cooldownMs);
          if (retryAfterMs > 0) {
            this.#cooldownUntilMs = this.#now() + retryAfterMs;
          }
          // Return status: 200 to DurableProviderStop so the in-flight fence clears on a clean 429,
          // while returning actualStatus: 429 + cooldown metadata to the caller.
          return {
            status: 200,
            payload: {
              status: 429,
              contentType: 'application/json',
              body: new TextEncoder().encode(JSON.stringify({ error: 'Rate limit exceeded', retryAfterMs })),
              cooldownActive: retryAfterMs > 0,
              retryAfterMs,
            },
          };
        }
        if (status === 413) {
          this.#payloadTooLargeCount++;
          return {
            status: 200,
            payload: {
              status: 413,
              contentType: 'application/json',
              body: new TextEncoder().encode(JSON.stringify({ error: 'Payload too large' })),
            },
          };
        }
        if (!Number.isInteger(status) || status < 200 || status >= 300) {
          return { status };
        }

        if (!response.body) {
          throw new Error('Missing response body');
        }

        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;

        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > RESPONSE_LIMIT) {
              throw new Error('Response too large');
            }
            chunks.push(value);
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }

        const totalBuf = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          totalBuf.set(chunk, offset);
          offset += chunk.byteLength;
        }

        this.#requestsSucceeded++;
        return { status: 200, payload: { status, contentType, body: totalBuf } };
      } catch (err: unknown) {
        if (timedOut) {
          throw new Error('FreeLLMAPI request timed out');
        }
        if (signal?.aborted) {
          throw new Error('FreeLLMAPI request aborted');
        }
        throw err;
      } finally {
        clearTimeout(timeoutTimer);
        if (signal) signal.removeEventListener('abort', onExternalAbort);
      }
    });

    if (!result.payload) {
      throw new Error('FreeLLMAPI request failed');
    }
    return result.payload;
  }
}
