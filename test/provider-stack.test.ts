import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Only the bridge's listener and namespace check are simulated. Its HTTP client
// still uses a real Unix socket, and the IPC server, relay and fence are real.
const io = vi.hoisted(() => ({ bridgeListener: false, server: undefined as any, ipcOptions: [] as unknown[] }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, readdirSync: (...args: Parameters<typeof fs.readdirSync>) =>
    args[0] === '/sys/class/net' ? ['lo'] : (fs.readdirSync as any)(...args) };
});
vi.mock('node:http', async (original) => {
  const http = await original<typeof import('node:http')>();
  return {
    ...http,
    createServer: (...args: any[]) => {
      if (!io.bridgeListener) return (http.createServer as any)(...args);
      const server = new EventEmitter() as any;
      server.handler = args[1];
      server.listen = (_port: number, _host: string, cb: () => void) => { server.listening = true; cb(); };
      server.close = (cb: () => void) => { server.listening = false; cb(); };
      io.server = server;
      return server;
    },
    request: (...args: any[]) => {
      io.ipcOptions.push(args[0]);
      return (http.request as any)(...args);
    },
  };
});
import { startProviderBridge, PROVIDER_BRIDGE_PLACEHOLDER } from '../src/provider-bridge.js';
import { startProviderIpc } from '../src/provider-ipc.js';
import { GeminiRelay } from '../src/gemini-relay.js';

const path = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
const key = 'private_fake_provider_credential_123';
const payload = Buffer.from('{"contents":[{"parts":[{"text":"synthetic"}]}]}');
const port = 4321;
let dir: string | undefined;
let ipc: Awaited<ReturnType<typeof startProviderIpc>> | undefined;
let bridge: Awaited<ReturnType<typeof startProviderBridge>> | undefined;

afterEach(async () => {
  await bridge?.close(); bridge = undefined;
  await ipc?.close(); ipc = undefined;
  vi.unstubAllGlobals();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  io.ipcOptions = [];
  io.bridgeListener = false;
});

async function setup() {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'provider-stack-'));
  const socket = join(dir, 'relay.sock');
  ipc = await startProviderIpc(new GeminiRelay(key, dir, 4), socket);
  io.bridgeListener = true;
  try { bridge = await startProviderBridge(socket, port); }
  finally { io.bridgeListener = false; }
  return socket;
}

// Synthetic incoming HTTP side; completion is driven by the real IPC reply.
function send(): Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = new EventEmitter() as any;
    socket.destroy = () => socket.emit('close');
    io.server.emit('connection', socket);
    const req = new EventEmitter() as any;
    Object.assign(req, { socket, method: 'POST', url: path, destroy() {}, rawHeaders: [
      'Host', `127.0.0.1:${port}`, 'Content-Type', 'application/json',
      'Content-Length', String(payload.length), 'x-goog-api-key', PROVIDER_BRIDGE_PLACEHOLDER,
    ] });
    const res = new EventEmitter() as any;
    res.writeHead = (status: number, headers: Record<string, unknown>) => { res.status = status; res.headers = headers; res.headersSent = true; };
    res.end = (body: Uint8Array | string) => resolve({ status: res.status, headers: res.headers, body: Buffer.from(body) });
    res.destroy = () => { res.destroyed = true; reject(new Error('Bridge response destroyed')); };
    io.server.handler(req, res);
    req.emit('data', payload); req.emit('end');
  });
}

describe('provider stack over Unix IPC', () => {
  it('fences a quota failure across retries and a recreated relay without leaking credentials', async () => {
    const fetchStub = vi.fn(async () => new Response(`quota ${key}`, { status: 429, headers: { 'x-private': key } }));
    vi.stubGlobal('fetch', fetchStub);
    const socket = await setup();
    const first = await send();
    expect(first.status).toBe(502);
    expect(first.body.toString()).toBe('Request rejected\n');
    expect(existsSync(join(dir!, 'nightshield-provider.fence'))).toBe(true);
    const second = await send();
    expect(second.status).toBe(502);
    await ipc!.close(); ipc = undefined;
    ipc = await startProviderIpc(new GeminiRelay(key, dir!, 4), socket);
    const third = await send();
    expect(third.status).toBe(502);
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([first, second, third, io.ipcOptions])).not.toContain(key);
    expect(io.ipcOptions).toHaveLength(3);
    expect(io.ipcOptions[0]).toMatchObject({ socketPath: socket, headers: { host: 'localhost', accept: 'text/event-stream' } });
    expect(JSON.stringify(io.ipcOptions)).not.toContain(PROVIDER_BRIDGE_PLACEHOLDER);
  });

  it('preserves successful SSE bytes through the complete stack and releases the fence', async () => {
    const bytes = Buffer.from('data: {"candidates":[{"finishReason":"STOP"}]}\n\ndata: [DONE]\n\n');
    const fetchStub = vi.fn(async () => new Response(bytes, { headers: { 'content-type': 'text/event-stream', 'x-private': key } }));
    vi.stubGlobal('fetch', fetchStub);
    await setup();
    for (let i = 0; i < 2; i++) {
      const result = await send();
      expect(result.status).toBe(200);
      expect(result.body).toEqual(bytes);
      expect(result.headers['content-type']).toBe('text/event-stream');
      expect(JSON.stringify(result.headers)).not.toContain(key);
      expect(existsSync(join(dir!, 'nightshield-provider.fence'))).toBe(false);
    }
    expect(fetchStub).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(io.ipcOptions)).not.toContain(key);
  });
});
