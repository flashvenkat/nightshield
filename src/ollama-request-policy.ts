const MODEL = 'qwen2.5-coder:7b-instruct-q4_K_M';
const MAX_BYTES = 256 * 1024;
const MAX_CONTEXT = 32_768;
const MAX_PREDICT = 4_096;
const chatKeys = new Set(['model', 'messages', 'stream', 'format', 'options', 'keep_alive', 'tools', 'think', 'truncate', 'shift']);
const showKeys = new Set(['model', 'verbose']);

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Prepare bounded, normalized native Ollama requests for a future local-only relay.
 * This performs no I/O and does not prove endpoint identity, prevent server cloud
 * fallback, enforce isolation, authorize inference, or start a worker. The relay
 * must send the returned bytes, not the original body: normalization removes JSON
 * duplicate-key ambiguity. The complete worker boundary remains fail-closed.
 */
export function prepareLocalOllamaRequest(method: string, path: string, body: Buffer): Buffer {
  try {
    if (method !== 'POST' || !['/api/show', '/api/chat'].includes(path) || !Buffer.isBuffer(body) || body.length < 2 || body.length > MAX_BYTES) throw 0;
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    const allowed = path === '/api/show' ? showKeys : chatKeys;
    if (!object(value) || Object.keys(value).some(key => !allowed.has(key)) || value.model !== MODEL) throw 0;
    if (path === '/api/show') {
      if (value.verbose !== undefined && typeof value.verbose !== 'boolean') throw 0;
    } else {
      if (!Array.isArray(value.messages) || value.messages.length < 1 || value.messages.length > 256 ||
          value.messages.some(message => !object(message)) ||
          (value.stream !== undefined && typeof value.stream !== 'boolean') ||
          (value.keep_alive !== undefined && value.keep_alive !== 0) ||
          (value.options !== undefined && !object(value.options))) throw 0;
      if (object(value.options)) {
        for (const [key, max] of [['num_ctx', MAX_CONTEXT], ['num_predict', MAX_PREDICT]] as const) {
          const limit = value.options[key];
          if (limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > max)) throw 0;
        }
      }
      value.options = { ...(object(value.options) ? value.options : {}), num_predict: object(value.options) && value.options.num_predict !== undefined ? value.options.num_predict : MAX_PREDICT };
      value.keep_alive = 0;
    }
    const normalized = Buffer.from(JSON.stringify(value));
    if (normalized.length > MAX_BYTES) throw 0;
    return normalized;
  } catch { throw new Error('Ollama request rejected'); }
}
