import { DurableProviderStop } from './durable-provider-stop.js';
import { DurableRequestBudget } from './durable-request-budget.js';

const PATH = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
const DESTINATION = `https://generativelanguage.googleapis.com${PATH}`;
const REQUEST_LIMIT = 256 * 1024;
const RESPONSE_LIMIT = 1024 * 1024;
const TIMEOUT_MS = 30_000;

// JSON.parse alone accepts duplicate keys, which can make validation and the
// provider disagree about which tools were requested. Reject duplicates at every
// object depth. JSON.parse has already checked syntax before this traversal.
function rejectDuplicateKeys(text: string): void {
  let pos = 0;
  const ws = () => { while (pos < text.length && /[\x20\t\r\n]/.test(text[pos])) pos++; };
  const string = (): string => {
    const start = pos++;
    while (pos < text.length) {
      if (text[pos] === '\\') { pos += 2; continue; }
      if (text[pos++] === '"') return JSON.parse(text.slice(start, pos)) as string;
    }
    throw new Error('Invalid JSON');
  };
  const value = (depth: number): void => {
    if (depth > 100) throw new Error('JSON too deep');
    ws();
    if (text[pos] === '{') {
      pos++; ws();
      const keys = new Set<string>();
      if (text[pos] === '}') { pos++; return; }
      for (;;) {
        ws(); const key = string();
        if (keys.has(key)) throw new Error('Duplicate JSON key');
        keys.add(key); ws(); pos++; value(depth + 1); ws();
        if (text[pos++] === '}') return;
      }
    }
    if (text[pos] === '[') {
      pos++; ws();
      if (text[pos] === ']') { pos++; return; }
      for (;;) {
        value(depth + 1); ws();
        if (text[pos++] === ']') return;
      }
    }
    if (text[pos] === '"') { string(); return; }
    while (pos < text.length && !/[\x20\t\r\n,\]}]/.test(text[pos])) pos++;
  };
  value(0);
}

// Validate the entire buffered stream before allowing the durable fence to release.
function validateCompletion(bytes: Uint8Array): void {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  // Require complete SSE frames; bare CR and an unterminated final frame are ambiguous.
  if (/\r(?!\n)/.test(text)) throw new Error('Invalid response');
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.endsWith('\n\n')) throw new Error('Invalid response');
  const lines = normalized.split('\n');
  const candidates = new Map<number, boolean>();
  let data: string[] = [];
  let hasFields = false;
  let done = false;
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i];
    if (line !== '') {
      if (done) throw new Error('Invalid response');
      hasFields = true;
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field !== 'data') throw new Error('Invalid response');
      data.push(value);
      continue;
    }
    if (!hasFields || data.length === 0) throw new Error('Invalid response');
    const payload = data.join('\n');
    data = []; hasFields = false;
    if (payload === '[DONE]') {
      if (candidates.size === 0 || [...candidates.values()].some((stopped) => !stopped)) throw new Error('Invalid response');
      done = true;
      continue;
    }
    const parsed: unknown = JSON.parse(payload);
    rejectDuplicateKeys(payload);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid response');
    const object = parsed as Record<string, unknown>;
    if (Object.hasOwn(object, 'error')) throw new Error('Invalid response');
    if (Object.hasOwn(object, 'promptFeedback')) {
      const feedback = object.promptFeedback;
      if (!feedback || typeof feedback !== 'object' || Array.isArray(feedback) ||
          (Object.hasOwn(feedback, 'blockReason') && (feedback as Record<string, unknown>).blockReason !== '')) throw new Error('Invalid response');
    }
    if (!Object.hasOwn(object, 'candidates')) {
      if (!Object.hasOwn(object, 'usageMetadata') || !object.usageMetadata || typeof object.usageMetadata !== 'object' || Array.isArray(object.usageMetadata)) throw new Error('Invalid response');
      continue;
    }
    if (!Array.isArray(object.candidates) || object.candidates.length === 0) throw new Error('Invalid response');
    const seen = new Set<number>();
    for (const candidate of object.candidates) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error('Invalid response');
      const entry = candidate as Record<string, unknown>;
      const index = Object.hasOwn(entry, 'index') ? entry.index : object.candidates.length === 1 ? 0 : undefined;
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || seen.has(index) || candidates.get(index) === true) throw new Error('Invalid response');
      seen.add(index);
      const reason = entry.finishReason;
      if (reason !== undefined && reason !== '' && reason !== 'STOP') throw new Error('Invalid response');
      candidates.set(index, reason === 'STOP');
    }
  }
  if (hasFields || candidates.size === 0 || [...candidates.values()].some((stopped) => !stopped)) throw new Error('Invalid response');
}

function validate(body: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!(body instanceof Uint8Array) || body.byteLength > REQUEST_LIMIT) throw new Error('Invalid relay request');
  // Own a copy: the caller cannot alter bytes between validation and fetch.
  const bytes = Uint8Array.from(body);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed: unknown = JSON.parse(text);
    rejectDuplicateKeys(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw 0;
    const object = parsed as Record<string, unknown>;
    if (Object.keys(object).some((key) => !['contents', 'generationConfig', 'systemInstruction', 'tools'].includes(key))) throw 0;
    if (!Array.isArray(object.contents)) throw 0;
    if ('tools' in object) {
      if (!Array.isArray(object.tools)) throw 0;
      for (const tool of object.tools) {
        if (!tool || typeof tool !== 'object' || Array.isArray(tool) ||
            Object.keys(tool).length !== 1 || !Object.hasOwn(tool, 'functionDeclarations') ||
            !Array.isArray(tool.functionDeclarations)) throw 0;
      }
    }
  } catch { throw new Error('Invalid relay request'); }
  return bytes;
}

/**
 * Trusted-process primitive, not a listener, launcher, network boundary, full
 * Gemini implementation, or billing control. A credential and this object must
 * remain outside the untrusted process. The caller must enforce its own IPC
 * boundary. SSE bytes are buffered (not streamed) with a fixed size/time limit;
 * no upstream headers or error details are returned. A durable fence shared by
 * all account users stays held until the complete successful body is read.
 */
export class GeminiRelay {
  readonly #key: string;
  readonly #stop: DurableProviderStop;
  readonly #budget: DurableRequestBudget;

  constructor(apiKey: string, fenceDirectory: string, maxRequests: number) {
    if (typeof apiKey !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(apiKey)) throw new Error('Invalid Gemini credential');
    try {
      this.#stop = new DurableProviderStop(fenceDirectory);
      this.#budget = new DurableRequestBudget(fenceDirectory, maxRequests);
    } catch { throw new Error('Invalid provider fence or request budget'); }
    this.#key = apiKey;
  }

  async relay(method: string, path: string, body: Uint8Array): Promise<{ status: 200; contentType: 'text/event-stream'; body: Uint8Array }> {
    if (method !== 'POST' || path !== PATH) throw new Error('Invalid relay request');
    const bytes = validate(body);
    const result = await this.#stop.send(async () => {
      // Persist the count while the shared stop fence is held, before any network I/O.
      // This required request limit is not a provider billing limit.
      this.#budget.consume();
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('Timeout')); }, TIMEOUT_MS);
      });
      const request = async () => {
        const response = await fetch(DESTINATION, {
          method: 'POST', headers: { 'accept': 'text/event-stream', 'content-type': 'application/json', 'x-goog-api-key': this.#key },
          body: bytes, redirect: 'error', signal: controller.signal,
        });
        if (controller.signal.aborted) throw new Error('Timeout');
        if (response.status !== 200) return { status: 500, body: new Uint8Array() };
        if (!response.body || !/^text\/event-stream(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')) throw new Error('Invalid response');
        reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const part = await reader.read();
          if (controller.signal.aborted) throw new Error('Timeout');
          if (part.done) break;
          size += part.value.byteLength;
          if (size > RESPONSE_LIMIT) throw new Error('Response too large');
          chunks.push(Uint8Array.from(part.value));
        }
        const body = Uint8Array.from(Buffer.concat(chunks, size));
        validateCompletion(body);
        return { status: response.status, body };
      };
      try { return await Promise.race([request(), timeout]); }
      finally {
        clearTimeout(timer);
        controller.abort();
        // A hostile or stuck source must not make timeout cleanup block the fence.
        if (reader) void reader.cancel().catch(() => {});
      }
    }).catch((error: unknown) => {
      const safe = ['Provider stopped; reconciliation required', 'Provider stopped after request failure; reconciliation required', 'Provider stopped after non-success response; reconciliation required'];
      if (error instanceof Error && safe.includes(error.message)) throw new Error(error.message);
      throw new Error('Relay failed; provider may require reconciliation');
    });
    return { status: 200, contentType: 'text/event-stream', body: result.body };
  }
}
