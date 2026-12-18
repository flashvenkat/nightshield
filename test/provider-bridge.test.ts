import { EventEmitter } from 'node:events';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ interfaces: ['lo'], server: undefined as any, calls: [] as any[], requests: [] as any[] }));
vi.mock('node:fs', async (original) => ({ ...(await original<typeof import('node:fs')>()), readdirSync: () => mocks.interfaces }));
vi.mock('node:http', () => ({
  createServer: (_options: unknown, handler: (...args: any[]) => void) => {
    const server = new EventEmitter() as any;
    server.handler = handler;
    server.listen = vi.fn((_port, _host, cb) => { server.listening = true; cb(); });
    server.close = vi.fn((cb?: () => void) => { server.listening = false; cb?.(); });
    mocks.server = server;
    return server;
  },
  request: (options: unknown, callback: (...args: any[]) => void) => {
    const upstream = new EventEmitter() as any;
    upstream.destroy = vi.fn(); upstream.end = vi.fn(); upstream.callback = callback;
    mocks.calls.push(options); mocks.requests.push(upstream);
    return upstream;
  },
}));
import { PROVIDER_BRIDGE_PLACEHOLDER, startProviderBridge } from '../src/provider-bridge.js';

const path = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
const port = 4321;
let bridge: Awaited<ReturnType<typeof startProviderBridge>> | undefined;
function incoming(overrides: { method?: string; path?: string; headers?: string[]; body?: string; end?: boolean } = {}) {
  const socket = new EventEmitter() as any;
  socket.destroy = vi.fn();
  mocks.server.emit('connection', socket);
  const req = new EventEmitter() as any;
  req.socket = socket; req.destroy = vi.fn(); req.method = overrides.method ?? 'POST'; req.url = overrides.path ?? path;
  const body = overrides.body ?? '{}';
  req.rawHeaders = overrides.headers ?? ['Host', `127.0.0.1:${port}`, 'Content-Type', 'application/json', 'Content-Length', String(Buffer.byteLength(body)), 'x-goog-api-key', PROVIDER_BRIDGE_PLACEHOLDER, 'User-Agent', 'tirion'];
  const res = new EventEmitter() as any;
  res.destroy = vi.fn(() => { res.destroyed = true; });
  res.writeHead = vi.fn((status, headers) => { res.status = status; res.headers = headers; res.headersSent = true; });
  res.end = vi.fn((data) => { res.body = data; });
  mocks.server.handler(req, res);
  if (overrides.end !== false) { req.emit('data', Buffer.from(body)); req.emit('end'); }
  return { req, res, socket };
}
function reply(options: { status?: number; headers?: Record<string, string>; body?: Buffer } = {}) {
  const r = new EventEmitter() as any;
  const body = options.body ?? Buffer.from('data: ok\n\n');
  r.statusCode = options.status ?? 200;
  r.headers = options.headers ?? { 'content-type': 'text/event-stream', 'content-length': String(body.length), 'x-secret': 'private-secret' };
  r.destroy = vi.fn();
  mocks.requests.at(-1).callback(r);
  r.emit('data', body); r.emit('end');
}
beforeEach(() => { mocks.interfaces = ['lo']; mocks.calls = []; mocks.requests = []; vi.useFakeTimers(); });
afterEach(async () => { await bridge?.close(); bridge = undefined; vi.useRealTimers(); });

describe('provider bridge (simulated IO)', () => {
  it('fails closed unless Linux has only lo, and binds exactly loopback', async () => {
    mocks.interfaces = ['lo', 'eth0'];
    await expect(startProviderBridge('/private/socket', port)).rejects.toThrow('Bridge precondition failed');
    mocks.interfaces = []; await expect(startProviderBridge('/private/socket', port)).rejects.toThrow();
    mocks.interfaces = ['lo']; await expect(startProviderBridge('relative', port)).rejects.toThrow();
    bridge = await startProviderBridge('/private/socket', port);
    expect(mocks.server.listen).toHaveBeenCalledWith(port, '127.0.0.1', expect.any(Function));
  });
  it('strips sentinel and user agent, constructs fixed safe IPC request and preserves SSE bytes', async () => {
    bridge = await startProviderBridge('/private/socket', port);
    const { res } = incoming();
    expect(mocks.calls).toEqual([{ socketPath: '/private/socket', method: 'POST', path, agent: false, headers: {
      host: 'localhost', connection: 'close', 'content-type': 'application/json', 'content-length': '2', accept: 'text/event-stream',
    } }]);
    expect(mocks.requests[0].end).toHaveBeenCalledWith(Buffer.from('{}'));
    const body = Buffer.from([0, 255, 10, 10]); reply({ body });
    expect(res.status).toBe(200); expect(res.body).toEqual(body);
    mocks.requests[0].emit('error', new Error('late error'));
    expect(res.destroy).not.toHaveBeenCalled();
    expect(JSON.stringify(res.headers)).not.toContain('private-secret');
  });
  it('rejects credentials, injection, ambiguity and oversized requests without dispatch', async () => {
    bridge = await startProviderBridge('/private/socket', port);
    const base = ['Host', `127.0.0.1:${port}`, 'Content-Type', 'application/json', 'Content-Length', '2', 'x-goog-api-key', PROVIDER_BRIDGE_PLACEHOLDER];
    for (const options of [
      { method: 'GET' }, { path: path + '&key=secret' }, { path: 'http://evil/' },
      { headers: [...base, 'Authorization', 'Bearer secret'] },
      { headers: [...base.slice(0, -1), 'real-secret'] }, { headers: base.slice(0, -2) },
      { headers: [...base, 'X-Goog-Api-Key', PROVIDER_BRIDGE_PLACEHOLDER] },
      { headers: [...base, 'Transfer-Encoding', 'chunked'] },
      { headers: ['Host', 'evil', ...base.slice(2)] },
      { headers: ['Host', `127.0.0.1:${port}`, 'Content-Type', 'application/json', 'Content-Length', '262145', 'x-goog-api-key', PROVIDER_BRIDGE_PLACEHOLDER] },
    ]) expect(incoming(options).res.status).toBeGreaterThanOrEqual(400);
    expect(mocks.calls).toHaveLength(0);
  });
  it('bounds headers, request body and IPC time, sanitizing errors', async () => {
    bridge = await startProviderBridge('/private/socket', port);
    const pending = incoming({ end: false }); vi.advanceTimersByTime(2000);
    expect(pending.res.status).toBe(408);
    const socket = new EventEmitter() as any; socket.destroy = vi.fn(); mocks.server.emit('connection', socket);
    vi.advanceTimersByTime(3000); expect(socket.destroy).toHaveBeenCalled();
    const timed = incoming(); vi.advanceTimersByTime(30000);
    expect(timed.res.status).toBe(504); expect(mocks.requests.at(-1).destroy).toHaveBeenCalled();
    const failed = incoming(); mocks.requests.at(-1).emit('error', new Error('private-secret'));
    expect(failed.res.status).toBe(502); expect(JSON.stringify(failed.res.body)).not.toContain('private-secret');
  });
  it('rejects unsafe upstream status, framing and oversized responses', async () => {
    bridge = await startProviderBridge('/private/socket', port);
    for (const options of [
      { status: 500 },
      { headers: { 'content-type': 'text/event-stream', 'content-length': '1048577' } },
      { headers: { 'content-type': 'text/event-stream', 'content-length': '1', 'transfer-encoding': 'chunked' } },
      { headers: { 'content-type': 'text/event-stream', 'content-length': '99' } },
    ] as Array<Parameters<typeof reply>[0]>) { const { res } = incoming(); reply(options); expect(res.status).toBe(502); }
  });
});
