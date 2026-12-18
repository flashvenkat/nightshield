import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReadStream } from 'node:tty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { provisionHostRelay } from '../src/provider-gateway.js';
import { startProviderIpc } from '../src/provider-ipc.js';

// The terminal and provider are synthetic. The only socket used is local Unix IPC.
const key = 'synthetic_host_credential_123';
const path = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
const payload = Buffer.from('{"contents":[{"parts":[{"text":"synthetic input"}]}]}');
const completion = 'data: {"candidates":[{"finishReason":"STOP"}]}\n\ndata: [DONE]\n\n';

class MockTerminal extends EventEmitter {
  isTTY = true;
  isRaw = false;
  destroyed = false;
  readableFlowing: boolean | null = false;
  readableLength = 0;
  modes: boolean[] = [];
  setRawMode(mode: boolean) { this.modes.push(mode); this.isRaw = mode; return this; }
  pause() { this.readableFlowing = false; return this; }
  resume() { this.readableFlowing = true; return this; }
}

let dir: string | undefined;
let service: Awaited<ReturnType<typeof startProviderIpc>> | undefined;
afterEach(async () => {
  await service?.close();
  service = undefined;
  vi.unstubAllGlobals();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

async function provision(max: number) {
  const tty = new MockTerminal();
  const pending = provisionHostRelay(tty as unknown as ReadStream, dir!, max);
  expect(tty.isRaw).toBe(true); // Input is emitted only after echo has been disabled.
  expect(tty.modes).toEqual([true]);
  tty.emit('data', Buffer.from(key + '\r'));
  const relay = await pending;
  expect(tty.modes).toEqual([true, false]);
  expect(tty.isRaw).toBe(false);
  expect(tty.readableFlowing).toBe(false);
  expect(tty.listenerCount('data')).toBe(0);
  return relay;
}

async function restart(max: number) {
  await service?.close();
  service = undefined;
  const relay = await provision(max);
  service = await startProviderIpc(relay, join(dir!, 'relay.sock'));
  expect(lstatSync(join(dir!, 'relay.sock')).mode & 0o777).toBe(0o600);
}

function send() {
  const options = {
    socketPath: join(dir!, 'relay.sock'), path, method: 'POST',
    headers: { host: 'localhost', 'content-type': 'application/json', accept: 'text/event-stream', 'content-length': String(payload.length), connection: 'close' },
  };
  return new Promise<{ status: number; headers: unknown; body: string; ipcRequest: string }>((resolve, reject) => {
    const req = request(options, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString(), ipcRequest: JSON.stringify(options) + payload.toString() }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function setupDirectory() {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'provisioned-stack-'));
}

describe('provisioned host relay over Unix IPC (offline)', () => {
  it('persists the fixed request cap across reprovisioning and rejects further IPC requests', async () => {
    setupDirectory();
    const fetchMock = vi.fn(async () => new Response(completion, { headers: { 'content-type': 'text/event-stream', 'x-private': key } }));
    vi.stubGlobal('fetch', fetchMock);
    await restart(2);
    expect(fetchMock).not.toHaveBeenCalled();
    const first = await send();
    expect(first.status).toBe(200);
    expect(first.body).toBe(completion);
    await restart(2);
    const second = await send();
    expect(second.status).toBe(200);
    expect(second.body).toBe(completion);
    const rejected = await send();
    expect(rejected.status).toBe(502);
    expect(rejected.body).toBe('Request rejected\n');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readFileSync(join(dir!, 'nightshield-request-budget', 'state'), 'utf8')).toBe('{"max":2,"count":2}');
    expect(existsSync(join(dir!, 'nightshield-provider.fence'))).toBe(true);
    await restart(2);
    const retry = await send();
    expect(retry.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([first, second, rejected, retry])).not.toContain(key);
    for (const [url, init] of fetchMock.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(url).toBe('https://generativelanguage.googleapis.com' + path);
      expect(init.method).toBe('POST');
      expect(init.headers).toMatchObject({ 'x-goog-api-key': key });
      expect(Buffer.from(init.body as Uint8Array)).toEqual(payload);
    }
  });

  it('retains the quota stop across reprovisioning without forwarding provider secrets', async () => {
    setupDirectory();
    const fetchMock = vi.fn(async () => new Response(`quota ${key}`, { status: 429, headers: { 'x-private': key } }));
    vi.stubGlobal('fetch', fetchMock);
    await restart(3);
    expect(fetchMock).not.toHaveBeenCalled();
    const first = await send();
    expect(first.status).toBe(502);
    expect(first.body).toBe('Request rejected\n');
    expect(existsSync(join(dir!, 'nightshield-provider.fence'))).toBe(true);
    expect(readFileSync(join(dir!, 'nightshield-request-budget', 'state'), 'utf8')).toBe('{"max":3,"count":1}');
    await restart(3);
    const retry = await send();
    expect(retry.status).toBe(502);
    expect(retry.body).toBe('Request rejected\n');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([first, retry])).not.toContain(key);
    expect(readFileSync(join(dir!, 'nightshield-request-budget', 'state'), 'utf8')).toBe('{"max":3,"count":1}');
  });
});
