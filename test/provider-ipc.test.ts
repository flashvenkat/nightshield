import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeminiRelay } from '../src/gemini-relay.js';
import { startProviderIpc } from '../src/provider-ipc.js';

const path = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
const body = Buffer.from('{"contents":[]}');
const bytes = Buffer.from([0, 255, 10, 100, 97, 116, 97, 58, 32, 10, 10]);
let dir: string;
let socketPath: string;
let service: Awaited<ReturnType<typeof startProviderIpc>> | undefined;
const fake = () => ({ relay: vi.fn(async () => ({ status: 200 as const, contentType: 'text/event-stream' as const, body: bytes })) });

function send(options: { method?: string; path?: string; headers?: Record<string, string>; body?: Buffer } = {}) {
  const payload = options.body ?? body;
  return new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
    const req = request({ socketPath, path: options.path ?? path, method: options.method ?? 'POST', headers: { 'content-type': 'application/json', 'content-length': String(payload.length), connection: 'close', ...options.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject); req.end(payload);
  });
}
function raw(data: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(socketPath, () => s.write(data));
    let result = '';
    s.on('data', (chunk) => { result += chunk.toString(); });
    s.on('end', () => resolve(result));
    s.on('error', (error: NodeJS.ErrnoException) => error.code === 'ECONNRESET' ? resolve(result) : reject(error));
  });
}
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'provider-ipc-')); socketPath = join(dir, 'relay.sock'); });
afterEach(async () => { await service?.close(); service = undefined; vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });

describe('provider IPC', () => {
  it('binds privately, preserves SSE bytes, forwards only the fixed call, and cleans up', async () => {
    const relay = fake(); service = await startProviderIpc(relay, socketPath);
    expect(lstatSync(socketPath).mode & 0o777).toBe(0o600);
    const result = await send();
    expect(result.status).toBe(200); expect(result.body).toEqual(bytes);
    expect(result.headers['content-type']).toBe('text/event-stream');
    expect(relay.relay).toHaveBeenCalledWith('POST', path, body);
    await Promise.all([service.close(), service.close()]);
    expect(existsSync(socketPath)).toBe(false);
  });

  it('refuses insecure, symlinked, or occupied locations without changing them', async () => {
    const relay = fake();
    chmodSync(dir, 0o755);
    await expect(startProviderIpc(relay, socketPath)).rejects.toThrow();
    chmodSync(dir, 0o700);
    writeFileSync(socketPath, 'keep');
    await expect(startProviderIpc(relay, socketPath)).rejects.toThrow();
    expect(readFileSync(socketPath, 'utf8')).toBe('keep');
    rmSync(socketPath); symlinkSync(join(dir, 'missing'), socketPath);
    await expect(startProviderIpc(relay, socketPath)).rejects.toThrow();
    expect(lstatSync(socketPath).isSymbolicLink()).toBe(true);
    rmSync(socketPath);
    const link = join(dir, 'link'); symlinkSync(dir, link);
    await expect(startProviderIpc(relay, join(link, 'socket'))).rejects.toThrow();
    await expect(startProviderIpc(relay, 'relative.sock')).rejects.toThrow();
  });

  it('rejects unsupported requests, headers, duplicate headers, and excessive bodies before relay', async () => {
    const relay = fake(); service = await startProviderIpc(relay, socketPath);
    const invalid: NonNullable<Parameters<typeof send>[0]>[] = [
      { method: 'GET' }, { path: path + '&key=secret' }, { path: 'https://evil.test/' },
      { headers: { authorization: 'Bearer private-secret' } }, { headers: { 'x-goog-api-key': 'private-secret' } },
      { headers: { 'content-type': 'text/plain' } }, { headers: { accept: '*/*' } },
      { body: Buffer.alloc(256 * 1024 + 1) },
    ];
    for (const options of invalid) expect((await send(options)).status).toBeGreaterThanOrEqual(400);
    const duplicate = await raw(`POST ${path} HTTP/1.1\r\nHost: local\r\nContent-Type: application/json\r\nContent-Type: application/json\r\nContent-Length: 0\r\n\r\n`);
    expect(duplicate).toContain('400');
    const chunked = await raw(`POST ${path} HTTP/1.1\r\nHost: local\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`);
    expect(chunked).toContain('400');
    expect(relay.relay).not.toHaveBeenCalled();
  });

  it('bounds slow headers and incomplete bodies', async () => {
    const relay = fake(); service = await startProviderIpc(relay, socketPath);
    const start = Date.now();
    const response = await raw(`POST ${path} HTTP/1.1\r\nHost: local\r\nContent-Type: application/json\r\nContent-Length: 10\r\n\r\nx`);
    expect(Date.now() - start).toBeLessThan(5000);
    expect(response).toContain('408');
    expect(relay.relay).not.toHaveBeenCalled();
    const partial = await raw('POST / HTTP/1.1\r\nHost:');
    expect(partial).toBe('');
  }, 8000);

  it('sanitizes relay errors and never exposes upstream metadata', async () => {
    const secret = 'private-secret';
    const relay = { relay: vi.fn().mockRejectedValueOnce(new Error(secret)).mockResolvedValueOnce({ status: 200, contentType: 'text/event-stream', body: bytes, headers: { 'x-secret': secret } }) };
    service = await startProviderIpc(relay, socketPath);
    const error = await send(); expect(error.status).toBe(502); expect(JSON.stringify(error)).not.toContain(secret);
    const success = await send(); expect(success.status).toBe(200); expect(JSON.stringify(success.headers)).not.toContain(secret);
    relay.relay.mockResolvedValueOnce({ status: 200, contentType: 'text/event-stream', body: Buffer.alloc(1024 * 1024 + 1) });
    expect((await send()).status).toBe(502);
  });

  it('allows concurrent calls and disconnects clients on shutdown without cancelling a dispatched relay', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const relay = { relay: vi.fn(async () => { await pending; return { status: 200 as const, contentType: 'text/event-stream' as const, body: bytes }; }) };
    service = await startProviderIpc(relay, socketPath);
    const requests = [send().catch(() => undefined), send().catch(() => undefined)];
    await vi.waitFor(() => expect(relay.relay).toHaveBeenCalledTimes(2));
    await service.close();
    expect(existsSync(socketPath)).toBe(false);
    release(); await Promise.all(requests);
  });

  it.each(['quota', 'unknown'])('keeps the real relay fence after %s completion using a no-network fetch stub', async (kind) => {
    const fetchMock = vi.fn(async () => {
      if (kind === 'unknown') throw new Error('private-secret');
      return new Response('private-secret', { status: 429, headers: { 'x-secret': 'private-secret' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const relay = new GeminiRelay('fake-key', dir, 4);
    service = await startProviderIpc(relay, socketPath);
    const invalid = await send({ body: Buffer.from('{malformed') });
    expect(invalid.status).toBe(502);
    expect(fetchMock).not.toHaveBeenCalled();
    const first = await send(); const second = await send();
    expect(first.status).toBe(502); expect(second.status).toBe(502);
    expect(JSON.stringify([first, second])).not.toContain('private-secret');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
