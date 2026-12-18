import { expect, it } from 'vitest';
import { prepareLocalOllamaRequest } from '../src/ollama-request-policy.js';

const model = 'qwen2.5-coder:7b-instruct-q4_K_M';
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));

it('normalizes native model requests and applies a response and residency bound', () => {
  expect(JSON.parse(prepareLocalOllamaRequest('POST', '/api/show', encode({ model })).toString())).toEqual({ model });
  const result = JSON.parse(prepareLocalOllamaRequest('POST', '/api/chat', encode({ model, messages: [{ role: 'user', content: 'synthetic' }], stream: true })).toString());
  expect(result).toMatchObject({ model, stream: true, keep_alive: 0, options: { num_predict: 4096 } });
  const duplicate = Buffer.from(`{"model":"cloud:latest","model":"${model}","messages":[{}]}`);
  expect(JSON.parse(prepareLocalOllamaRequest('POST', '/api/chat', duplicate).toString()).model).toBe(model);
});

it('rejects cloud models, unrecognized endpoints, malformed bodies and excessive limits', () => {
  const valid = { model, messages: [{}] };
  for (const [method, path, body] of [
    ['GET', '/api/chat', encode(valid)], ['POST', '/api/pull', encode(valid)],
    ['POST', '/api/chat', encode({ ...valid, model: 'cloud:latest' })],
    ['POST', '/api/chat', encode({ ...valid, options: { num_ctx: 32769 } })],
    ['POST', '/api/chat', encode({ ...valid, options: { num_predict: -1 } })],
    ['POST', '/api/chat', encode({ ...valid, keep_alive: -1 })],
    ['POST', '/api/chat', encode({ ...valid, unexpected: true })],
    ['POST', '/api/chat', Buffer.from('{broken')],
    ['POST', '/api/show', Buffer.alloc(256 * 1024 + 1)],
  ] as const) expect(() => prepareLocalOllamaRequest(method, path, body)).toThrow('Ollama request rejected');
});
