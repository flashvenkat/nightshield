import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderBroker } from '../src/provider-broker.js';

const key = 'test-key-not-a-credential';
const model = 'gemini-3.8-flash';

let fenceDirectory: string;
beforeEach(() => { fenceDirectory = mkdtempSync(join(tmpdir(), 'nightshield-broker-')); });
afterEach(() => { vi.unstubAllGlobals(); rmSync(fenceDirectory, { recursive: true, force: true }); });

describe('provider broker', () => {
  it('uses only the selected Gemini endpoint and fixed headers and body', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const broker = new ProviderBroker(model, key, fenceDirectory);
    const prompt = 'text with /paths, headers and "quotes"';
    await expect(broker.generate(prompt)).resolves.toBe('{"ok":true}');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
    expect(options.method).toBe('POST');
    expect(options.redirect).toBe('error');
    expect(options.headers).toEqual({ 'content-type': 'application/json', 'x-goog-api-key': key });
    expect(JSON.parse(options.body)).toEqual({ contents: [{ role: 'user', parts: [{ text: prompt }] }] });
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it.each(['gemini-2.5-flash', '../gemini-x', 'gemini-x/../../other', 'gemini-x:streamGenerateContent', 'gemini-x?key=bad', 'gemini-x%2fother', 'gemini-x\r\nHeader: x', 'https://evil.test', 'gemini-X'])('rejects model injection %s', (bad) => {
    expect(() => new ProviderBroker(bad, key, fenceDirectory)).toThrow('Invalid Gemini model');
  });

  it.each(['', 'key\r\nx-injected: yes', 'key with spaces', 'key:bad'])('rejects invalid credential without echoing it', (bad) => {
    expect(() => new ProviderBroker(model, bad, fenceDirectory)).toThrow('Invalid Gemini credential');
  });

  it.each([301, 302, 402, 429, 500])('permanently stops on HTTP %i without exposing the response', async (status) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('sensitive error', { status, headers: { location: 'https://evil.test/' } }));
    vi.stubGlobal('fetch', fetchMock);
    const broker = new ProviderBroker(model, key, fenceDirectory);
    await expect(broker.generate('one')).rejects.toThrow('Provider stopped after non-success response');
    await expect(broker.generate('two')).rejects.toThrow('Provider stopped');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sanitizes transport failures including redirect errors and stops', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error(`redirect or secret ${key}`));
    vi.stubGlobal('fetch', fetchMock);
    const broker = new ProviderBroker(model, key, fenceDirectory);
    await expect(broker.generate('one')).rejects.toThrow('Provider stopped after request failure');
    await expect(broker.generate('two')).rejects.toThrow('Provider stopped');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects concurrent requests and retains the fence after quota failure', async () => {
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn().mockImplementation(() => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    const broker = new ProviderBroker(model, key, fenceDirectory);
    const first = broker.generate('one');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await expect(broker.generate('two')).rejects.toThrow('Provider stopped');
    finish(new Response('quota', { status: 429 }));
    await expect(first).rejects.toThrow('Provider stopped');
    await expect(new ProviderBroker(model, key, fenceDirectory).generate('three')).rejects.toThrow('Provider stopped');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('allows another request only after a successful response is fully read', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok'));
    // Response bodies are one-shot, so provide a fresh instance each time.
    fetchMock.mockImplementation(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const broker = new ProviderBroker(model, key, fenceDirectory);
    await expect(broker.generate('one')).resolves.toBe('ok');
    await expect(broker.generate('two')).resolves.toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops on a body read failure', async () => {
    const body = new ReadableStream({ start(controller) { controller.error(new Error(`secret ${key}`)); } });
    const fetchMock = vi.fn().mockResolvedValue(new Response(body));
    vi.stubGlobal('fetch', fetchMock);
    const broker = new ProviderBroker(model, key, fenceDirectory);
    await expect(broker.generate('one')).rejects.toThrow('Provider stopped after request failure');
    await expect(broker.generate('two')).rejects.toThrow('Provider stopped');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops on an oversized response', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('x'.repeat(1024 * 1024 + 1)));
    vi.stubGlobal('fetch', fetchMock);
    const broker = new ProviderBroker(model, key, fenceDirectory);
    await expect(broker.generate('one')).rejects.toThrow('Provider stopped after request failure');
    await expect(broker.generate('two')).rejects.toThrow('Provider stopped');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops on invalid prompt without sending', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const broker = new ProviderBroker(model, key, fenceDirectory);
    await expect(broker.generate('x'.repeat(256 * 1024 + 1))).rejects.toThrow('Provider stopped');
    await expect(broker.generate('valid')).rejects.toThrow('Provider stopped');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
