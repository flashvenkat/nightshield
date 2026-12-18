import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { lstatSync, realpathSync, chmodSync } from 'node:fs';
import { isAbsolute, resolve, dirname } from 'node:path';
import type { Socket } from 'node:net';
import type { GeminiRelay } from './gemini-relay.js';

const PATH = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
const REQUEST_LIMIT = 256 * 1024;
const RESPONSE_LIMIT = 1024 * 1024;
const HEADER_TIMEOUT_MS = 3_000;
const BODY_TIMEOUT_MS = 2_000;
const MAX_ACTIVE = 16;

/**
 * Local IPC primitive only. The trusted caller supplies an existing relay and a
 * private, trusted directory, including exclusive control over its contents and
 * ancestors. This does not launch or isolate a client, or verify billing.
 * Closing disconnects clients but does not cancel an already dispatched relay;
 * its own durable fence and completion rules remain authoritative.
 */
export async function startProviderIpc(relay: Pick<GeminiRelay, 'relay'>, socketPath: string): Promise<{ close(): Promise<void> }> {
  try {
    if (!isAbsolute(socketPath) || resolve(socketPath) !== socketPath || !process.getuid) throw 0;
    const dir = dirname(socketPath);
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700 || realpathSync(dir) !== dir) throw 0;
    try { lstatSync(socketPath); throw 0; } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw 0;
    }
  } catch { throw new Error('Invalid IPC socket location'); }

  const sockets = new Set<Socket>();
  let active = 0;
  let closing = false;
  const fail = (res: ServerResponse, status: number) => {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(status, { 'content-type': 'text/plain', 'connection': 'close' });
      res.end('Request rejected\n');
    }
  };
  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    const socket = req.socket as Socket & { headerTimer?: NodeJS.Timeout; handled?: boolean };
    if (socket.handled) { socket.destroy(); return; }
    socket.handled = true;
    clearTimeout(socket.headerTimer);
    const raw = req.rawHeaders;
    const headers = new Map<string, string>();
    for (let i = 0; i < raw.length; i += 2) {
      const name = raw[i].toLowerCase();
      if (headers.has(name) || !['host', 'connection', 'content-type', 'content-length', 'accept'].includes(name)) { fail(res, 400); return; }
      headers.set(name, raw[i + 1]);
    }
    const lengthText = headers.get('content-length');
    const length = lengthText && /^(0|[1-9][0-9]*)$/.test(lengthText) ? Number(lengthText) : Number.NaN;
    if (closing || req.method !== 'POST' || req.url !== PATH || !Number.isSafeInteger(length) || length < 0 ||
        headers.get('content-type')?.toLowerCase() !== 'application/json' ||
        (headers.has('accept') && headers.get('accept')?.toLowerCase() !== 'text/event-stream') ||
        (headers.has('connection') && headers.get('connection')?.toLowerCase() !== 'close')) { fail(res, 400); return; }
    if (length > REQUEST_LIMIT) { fail(res, 413); return; }
    if (active >= MAX_ACTIVE) { fail(res, 503); return; }
    active++;
    let finished = false;
    const chunks: Buffer[] = [];
    let size = 0;
    const bodyTimer = setTimeout(() => { fail(res, 408); req.destroy(); }, BODY_TIMEOUT_MS);
    const finish = () => { if (!finished) { finished = true; clearTimeout(bodyTimer); active--; } };
    req.on('error', finish);
    req.on('aborted', finish);
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > length || size > REQUEST_LIMIT) { finish(); fail(res, 413); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      clearTimeout(bodyTimer);
      if (finished) return;
      if (size !== length) { finish(); fail(res, 400); return; }
      void (async () => {
        try {
          const result = await relay.relay('POST', PATH, Buffer.concat(chunks, size));
          if (result.status !== 200 || result.contentType !== 'text/event-stream' || !(result.body instanceof Uint8Array) || result.body.byteLength > RESPONSE_LIMIT) throw 0;
          if (!res.destroyed && !closing) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'content-length': result.body.byteLength, 'connection': 'close' });
            res.end(result.body);
          }
        } catch { fail(res, 502); }
        finally { finish(); }
      })();
    });
  });
  server.maxConnections = 32;
  server.on('connection', (socket) => {
    sockets.add(socket);
    const timed = socket as Socket & { headerTimer?: NodeJS.Timeout };
    timed.headerTimer = setTimeout(() => socket.destroy(), HEADER_TIMEOUT_MS);
    socket.on('close', () => { clearTimeout(timed.headerTimer); sockets.delete(socket); });
    socket.on('error', () => {});
  });
  // Do not allow asynchronous server errors (which may contain paths) to be logged.
  server.on('error', () => {});
  server.on('clientError', (_error, socket) => { socket.destroy(); });
  server.on('checkContinue', (_req, res) => fail(res, 417));
  server.on('checkExpectation', (_req, res) => fail(res, 417));
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.on('connect', (_req, socket) => socket.destroy());
  try {
    await new Promise<void>((ok, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => { server.removeListener('error', reject); ok(); });
    });
    // The enclosing directory prevents access during the bind/chmod interval.
    chmodSync(socketPath, 0o600);
  } catch {
    if (server.listening) await new Promise<void>((ok) => server.close(() => ok()));
    throw new Error('IPC startup failed');
  }
  let closePromise: Promise<void> | undefined;
  return { close() {
    if (!closePromise) {
      closing = true;
      closePromise = new Promise<void>((ok) => { server.close(() => ok()); for (const socket of sockets) socket.destroy(); });
    }
    return closePromise;
  } };
}
