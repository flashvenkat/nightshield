import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeminiRelay } from '../src/gemini-relay.js';

const path = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
const key = 'fake-test-key';
const encode = (s: string) => new TextEncoder().encode(s);
const payload = encode('{ "contents": [], "generationConfig": {}, "systemInstruction": {}, "tools": [{"functionDeclarations": []}] }');
const success = 'data: {"candidates":[{"finishReason":"STOP"}]}\n\n';
const sse = (body: string) => new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'x-secret': 'private' } });
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gemini-relay-')); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });

describe('Gemini relay', () => {
  it('sends the original bytes to the fixed endpoint with constructed headers and returns only fixed metadata', async () => {
    const fetchMock = vi.fn(async () => sse(success));
    vi.stubGlobal('fetch', fetchMock);
    const relay = new GeminiRelay(key, dir, 4);
    const result = await relay.relay('POST', path, payload);
    expect(result).toEqual({ status: 200, contentType: 'text/event-stream', body: encode(success) });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com' + path);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ accept: 'text/event-stream', 'content-type': 'application/json', 'x-goog-api-key': key });
    expect(init.body).toEqual(payload);
    expect(init.body).not.toBe(payload);
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([['GET', path], ['post', path], ['POST', path + '&key=x'], ['POST', 'https://evil.test' + path], ['POST', '/v1beta/models/gemini-3.8-flash:generateContent']])('rejects method/path %s %s', async (method, url) => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    await expect(new GeminiRelay(key, dir, 4).relay(method, url, payload)).rejects.toThrow('Invalid relay request');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    '{"contents":[],"tools":[{"googleSearch":{}}]}',
    '{"contents":[],"tools":[{"functionDeclarations":[],"codeExecution":{}}]}',
    '{"contents":[],"tools":[{"functionDeclarations":{}}]}',
    '{"contents":[],"tools":{}}',
    '{"contents":[],"tools":[{"functionDeclarations":[]}],"tools":[{"googleSearch":{}}]}',
    '{"contents":[],"tools":[{"functionDeclarations":[],"functionDeclara\\u0074ions":[]}]}',
    '{"contents":[],"cachedContent":"external"}',
    '{"contents":[]',
  ])('rejects invalid or ambiguous request %s', async (json) => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    await expect(new GeminiRelay(key, dir, 4).relay('POST', path, encode(json))).rejects.toThrow('Invalid relay request');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves split UTF-8 bytes and multiline CRLF events for multiple candidates', async () => {
    const original = encode(': comment\r\ndata: {"candidates":[\r\ndata: {"index":0,"content":{"parts":[{"text":"café"}]}},\r\ndata: {"index":1}]}\r\n\r\ndata: {"candidates":[{"index":1,"finishReason":"STOP"},{"index":0,"finishReason":"STOP"}]}\n\r\ndata: [DONE]\r\n\r\n');
    const fetchMock = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        for (const byte of original) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await new GeminiRelay(key, dir, 4).relay('POST', path, payload)).body).toEqual(original);
    expect((await new GeminiRelay(key, dir, 4).relay('POST', path, payload)).body).toEqual(original);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['empty', ''],
    ['empty event', '\n\n'],
    ['missing data', ': comment\n\n'],
    ['unterminated event', 'data: {"candidates":[{"finishReason":"STOP"}]}\n'],
    ['truncated JSON', 'data: {"candidates":\n\n'],
    ['malformed JSON', 'data: not-json\n\n'],
    ['JSON array', 'data: []\n\n'],
    ['empty object', 'data: {}\n\n'],
    ['empty candidates', 'data: {"candidates":[]}\n\n'],
    ['no candidates', 'data: {"usageMetadata":{}}\n\n'],
    ['missing STOP', 'data: {"candidates":[{"content":{}}]}\n\n'],
    ['empty finish reason', 'data: {"candidates":[{"finishReason":""}]}\n\n'],
    ['MAX_TOKENS', 'data: {"candidates":[{"finishReason":"MAX_TOKENS"}]}\n\n'],
    ['SAFETY', 'data: {"candidates":[{"finishReason":"SAFETY"}]}\n\n'],
    ['unknown reason', 'data: {"candidates":[{"finishReason":"FUTURE"}]}\n\n'],
    ['null reason', 'data: {"candidates":[{"finishReason":null}]}\n\n'],
    ['in-band error', success + 'data: {"error":{"message":"private"}}\n\n'],
    ['blocked prompt', 'data: {"promptFeedback":{"blockReason":"SAFETY"},"candidates":[{"finishReason":"STOP"}]}\n\n'],
    ['duplicate key', 'data: {"candidates":[{"finishReason":"SAFETY","finishReason":"STOP"}]}\n\n'],
    ['one candidate incomplete', 'data: {"candidates":[{"index":0,"finishReason":"STOP"},{"index":1}]}\n\n'],
    ['ambiguous indices', 'data: {"candidates":[{"finishReason":"STOP"},{"finishReason":"STOP"}]}\n\n'],
    ['candidate after STOP', success + 'data: {"candidates":[{"finishReason":"STOP"}]}\n\n'],
    ['early DONE', 'data: [DONE]\n\n' + success],
    ['data after DONE', success + 'data: [DONE]\n\n' + success],
    ['unknown SSE field', 'event: error\ndata: {"candidates":[{"finishReason":"STOP"}]}\n\n'],
    ['bare CR', 'data: {"candidates":[{"finishReason":"STOP"}]}\r\r'],
  ])('keeps the durable fence for %s', async (_name, body) => {
    const fetchMock = vi.fn(async () => sse(body));
    vi.stubGlobal('fetch', fetchMock);
    await expect(new GeminiRelay(key, dir, 4).relay('POST', path, payload)).rejects.toThrow('Provider stopped after request failure');
    await expect(new GeminiRelay(key, dir, 4).relay('POST', path, payload)).rejects.toThrow('Provider stopped');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the fence on invalid UTF-8 without exposing response bytes', async () => {
    const bytes = new Uint8Array([...encode(success), 0xff]);
    const fetchMock = vi.fn(async () => new Response(bytes, { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(new GeminiRelay(key, dir, 4).relay('POST', path, payload)).rejects.toThrow('Provider stopped after request failure');
    await expect(new GeminiRelay(key, dir, 4).relay('POST', path, payload)).rejects.toThrow('Provider stopped');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('bounds request bytes and rejects malformed UTF-8', async () => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    const relay = new GeminiRelay(key, dir, 4);
    await expect(relay.relay('POST', path, new Uint8Array(256 * 1024 + 1))).rejects.toThrow('Invalid relay request');
    await expect(relay.relay('POST', path, new Uint8Array([0xff]))).rejects.toThrow('Invalid relay request');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([201, 301, 302, 429, 500])('retains the durable fence for upstream status %i, without exposing details', async (status) => {
    const fetchMock = vi.fn(async () => new Response('private response', { status, headers: { location: 'https://evil.test/secret' } }));
    vi.stubGlobal('fetch', fetchMock);
    const relay = new GeminiRelay(key, dir, 4);
    await expect(relay.relay('POST', path, payload)).rejects.toThrow('Provider stopped after non-success response');
    await expect(new GeminiRelay(key, dir, 4).relay('POST', path, payload)).rejects.toThrow('Provider stopped');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('persists an explicit lifetime request limit and stops before another fetch', async () => {
    const fetchMock = vi.fn(async () => sse(success));
    vi.stubGlobal('fetch', fetchMock);
    await new GeminiRelay(key, dir, 1).relay('POST', path, payload);
    await expect(new GeminiRelay(key, dir, 1).relay('POST', path, payload)).rejects.toThrow('reconciliation');
    await expect(new GeminiRelay(key, dir, 1).relay('POST', path, payload)).rejects.toThrow('reconciliation');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('cannot bypass a pinned limit by constructing another relay with a larger maximum', async () => {
    const fetchMock = vi.fn(async () => sse(success));
    vi.stubGlobal('fetch', fetchMock);
    await new GeminiRelay(key, dir, 2).relay('POST', path, payload);
    await expect(new GeminiRelay(key, dir, 3).relay('POST', path, payload)).rejects.toThrow('reconciliation');
    await expect(new GeminiRelay(key, dir, 2).relay('POST', path, payload)).rejects.toThrow('reconciliation');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid request limit without dispatching a request', () => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    expect(() => new GeminiRelay(key, dir, 0)).toThrow('request budget');
    expect(() => new GeminiRelay(key, dir, undefined as unknown as number)).toThrow('request budget');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sanitizes transport errors and never retries', async () => {
    const fetchMock = vi.fn(async () => { throw new Error(`redirect ${key} https://evil.test`); });
    vi.stubGlobal('fetch', fetchMock);
    const relay = new GeminiRelay(key, dir, 4);
    await expect(relay.relay('POST', path, payload)).rejects.toThrow('Provider stopped after request failure');
    await expect(relay.relay('POST', path, payload)).rejects.toThrow('Provider stopped');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('holds the fence while consuming the body and releases it after completion', async () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const fetchMock = vi.fn().mockImplementationOnce(async () => new Response(new ReadableStream({ start(c) { stream = c; } }), { headers: { 'content-type': 'text/event-stream' } })).mockImplementation(async () => sse(success));
    vi.stubGlobal('fetch', fetchMock);
    const relay = new GeminiRelay(key, dir, 4);
    const first = relay.relay('POST', path, payload);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await expect(new GeminiRelay(key, dir, 4).relay('POST', path, payload)).rejects.toThrow('Provider stopped');
    stream.enqueue(encode(success)); stream.close();
    await expect(first).resolves.toMatchObject({ status: 200 });
    await expect(relay.relay('POST', path, payload)).resolves.toMatchObject({ status: 200 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(['large', 'bad-type', 'read-failure'])('retains fence after %s response', async (kind) => {
    const response = kind === 'large' ? sse('x'.repeat(1024 * 1024 + 1)) : kind === 'bad-type' ? new Response('secret') : new Response(new ReadableStream({ start(c) { c.error(new Error('secret')); } }), { headers: { 'content-type': 'text/event-stream' } });
    const fetchMock = vi.fn(async () => response); vi.stubGlobal('fetch', fetchMock);
    const relay = new GeminiRelay(key, dir, 4);
    await expect(relay.relay('POST', path, payload)).rejects.toThrow('Provider stopped after request failure');
    await expect(relay.relay('POST', path, payload)).rejects.toThrow('Provider stopped');
  });

  it('times out even if a body source ignores abort and keeps the fence', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }), { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    const relay = new GeminiRelay(key, dir, 4);
    const pending = relay.relay('POST', path, payload);
    const assertion = expect(pending).rejects.toThrow('Provider stopped after request failure');
    await vi.advanceTimersByTimeAsync(30_001);
    await assertion;
    await expect(relay.relay('POST', path, payload)).rejects.toThrow('Provider stopped');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed credentials without disclosing them', () => {
    expect(() => new GeminiRelay('secret\r\ninjected', dir, 4)).toThrow('Invalid Gemini credential');
  });
});
