import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReadStream } from 'node:tty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { provisionHostRelay } from '../src/provider-gateway.js';

class Terminal extends EventEmitter {
  isTTY = true;
  isRaw = false;
  destroyed = false;
  readableFlowing: boolean | null = false;
  readableLength = 0;
  setRawMode(mode: boolean) { this.isRaw = mode; return this; }
  pause() { this.readableFlowing = false; return this; }
  resume() { this.readableFlowing = true; return this; }
}
const path = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
const roots: string[] = [];
afterEach(() => { vi.unstubAllGlobals(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('host relay provisioning', () => {
  it('reads only a dummy credential into the relay and enforces the durable request cap', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nightshield-gateway-')); roots.push(root);
    const terminal = new Terminal();
    const fetchMock = vi.fn(async () => new Response('data: {"candidates":[{"finishReason":"STOP"}]}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    const pending = provisionHostRelay(terminal as unknown as ReadStream, root, 1);
    expect(terminal.isRaw).toBe(true);
    terminal.emit('data', Buffer.from('dummy-host-only\r'));
    const relay = await pending;
    expect(terminal.isRaw).toBe(false);
    expect(JSON.stringify(relay)).not.toContain('dummy-host-only');
    expect(fetchMock).not.toHaveBeenCalled();
    const body = Buffer.from('{"contents":[]}');
    await relay.relay('POST', path, body);
    await expect(relay.relay('POST', path, body)).rejects.toThrow('reconciliation');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('rejects invalid policy before reading from the terminal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nightshield-gateway-')); roots.push(root);
    const terminal = new Terminal();
    await expect(provisionHostRelay(terminal as unknown as ReadStream, root, 0)).rejects.toThrow('request budget');
    expect(terminal.isRaw).toBe(false);
    expect(terminal.listenerCount('data')).toBe(0);
  });
});
