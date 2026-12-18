import { readdirSync } from 'node:fs';
import { createServer, request, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { isAbsolute, resolve } from 'node:path';

const PATH = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
/** Public sentinel, never a credential. Clients must use this exact value. */
export const PROVIDER_BRIDGE_PLACEHOLDER = 'nightshield-placeholder';
const REQUEST_LIMIT = 256 * 1024;
const RESPONSE_LIMIT = 1024 * 1024;
const HEADER_MS = 3_000;
const BODY_MS = 2_000;
const IPC_MS = 30_000;
const MAX_ACTIVE = 16;

/**
 * Loopback-to-IPC primitive only. The caller must provide the intended private,
 * trusted socket path and select a port. This does not establish a socket mount,
 * container isolation, a launcher, billing, or authorization. The namespace
 * check is a startup check, not a guarantee against later network changes.
 */
export async function startProviderBridge(socketPath: string, port: number): Promise<{ close(): Promise<void> }> {
  try {
    if (process.platform !== 'linux' || !isAbsolute(socketPath) || resolve(socketPath) !== socketPath ||
        !Number.isInteger(port) || port < 1 || port > 65535) throw 0;
    const interfaces = readdirSync('/sys/class/net');
    if (interfaces.length !== 1 || interfaces[0] !== 'lo') throw 0;
  } catch { throw new Error('Bridge precondition failed'); }

  const sockets = new Set<Socket>();
  const upstreams = new Set<ReturnType<typeof request>>();
  let active = 0;
  let closing = false;
  const fail = (res: ServerResponse, status: number) => {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
      res.end('Request rejected\n');
    } else if (!res.destroyed) res.destroy();
  };
  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    const socket = req.socket as Socket & { headerTimer?: NodeJS.Timeout; handled?: boolean };
    if (socket.handled) { socket.destroy(); return; }
    socket.handled = true;
    clearTimeout(socket.headerTimer);
    const headers = new Map<string, string>();
    const allowed = ['host', 'connection', 'content-type', 'content-length', 'accept', 'user-agent', 'x-goog-api-key'];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i].toLowerCase();
      if (!allowed.includes(name) || headers.has(name)) { fail(res, 400); return; }
      headers.set(name, req.rawHeaders[i + 1]);
    }
    const text = headers.get('content-length');
    const length = text && /^(0|[1-9][0-9]*)$/.test(text) ? Number(text) : Number.NaN;
    if (closing || req.method !== 'POST' || req.url !== PATH ||
        headers.get('host') !== `127.0.0.1:${port}` || headers.get('x-goog-api-key') !== PROVIDER_BRIDGE_PLACEHOLDER ||
        headers.get('content-type')?.toLowerCase() !== 'application/json' ||
        (headers.has('accept') && !['text/event-stream', '*/*'].includes(headers.get('accept')!.toLowerCase())) ||
        (headers.has('connection') && !['close', 'keep-alive'].includes(headers.get('connection')!.toLowerCase())) ||
        (headers.get('user-agent')?.length ?? 0) > 512 || !Number.isSafeInteger(length) || length < 0) { fail(res, 400); return; }
    if (length > REQUEST_LIMIT) { fail(res, 413); return; }
    if (active >= MAX_ACTIVE) { fail(res, 503); return; }
    active++;
    let done = false;
    let upstream: ReturnType<typeof request> | undefined;
    let ipcTimer: NodeJS.Timeout | undefined;
    const bodyTimer = setTimeout(() => { fail(res, 408); finish(); req.destroy(); }, BODY_MS);
    const finish = () => {
      if (done) return;
      done = true; active--; clearTimeout(bodyTimer); clearTimeout(ipcTimer);
      if (upstream) { upstreams.delete(upstream); upstream.destroy(); }
    };
    res.on('close', finish);
    req.on('error', finish);
    req.on('aborted', finish);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > length || size > REQUEST_LIMIT) { fail(res, 413); finish(); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      clearTimeout(bodyTimer);
      if (done) return;
      if (size !== length) { fail(res, 400); finish(); return; }
      try {
        upstream = request({ socketPath, method: 'POST', path: PATH, agent: false, headers: {
          host: 'localhost', connection: 'close', 'content-type': 'application/json',
          'content-length': String(size), accept: 'text/event-stream',
        } }, (reply) => {
          const responseLength = reply.headers['content-length'];
          const n = typeof responseLength === 'string' && /^(0|[1-9][0-9]*)$/.test(responseLength) ? Number(responseLength) : Number.NaN;
          if (reply.statusCode !== 200 || reply.headers['content-type'] !== 'text/event-stream' ||
              !Number.isSafeInteger(n) || n < 0 || n > RESPONSE_LIMIT || reply.headers['transfer-encoding']) {
            reply.destroy(); fail(res, 502); finish(); return;
          }
          const parts: Buffer[] = [];
          let received = 0;
          reply.on('data', (chunk: Buffer) => {
            if (done) return;
            received += chunk.length;
            if (received > n || received > RESPONSE_LIMIT) { reply.destroy(); fail(res, 502); finish(); return; }
            parts.push(chunk);
          });
          reply.on('error', () => { if (!done) { fail(res, 502); finish(); } });
          reply.on('aborted', () => { if (!done) { fail(res, 502); finish(); } });
          reply.on('end', () => {
            if (done) return;
            if (received !== n) { fail(res, 502); finish(); return; }
            res.writeHead(200, { 'content-type': 'text/event-stream', 'content-length': String(n), connection: 'close' });
            res.end(Buffer.concat(parts, received)); finish();
          });
        });
        upstreams.add(upstream);
        upstream.on('error', () => { if (!done) { fail(res, 502); finish(); } });
        ipcTimer = setTimeout(() => { fail(res, 504); finish(); }, IPC_MS);
        upstream.end(Buffer.concat(chunks, size));
      } catch { fail(res, 502); finish(); }
    });
  });
  server.maxConnections = 32;
  server.on('connection', (socket) => {
    sockets.add(socket);
    const timed = socket as Socket & { headerTimer?: NodeJS.Timeout };
    timed.headerTimer = setTimeout(() => socket.destroy(), HEADER_MS);
    socket.on('close', () => { clearTimeout(timed.headerTimer); sockets.delete(socket); });
    socket.on('error', () => {});
  });
  server.on('error', () => {});
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('checkContinue', (_req, res) => fail(res, 417));
  server.on('checkExpectation', (_req, res) => fail(res, 417));
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.on('connect', (_req, socket) => socket.destroy());
  try {
    await new Promise<void>((ok, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); ok(); });
    });
  } catch { if (server.listening) server.close(); throw new Error('Bridge startup failed'); }
  let closePromise: Promise<void> | undefined;
  return { close() {
    if (!closePromise) {
      closing = true;
      closePromise = new Promise<void>((ok) => {
        server.close(() => ok());
        for (const socket of sockets) socket.destroy();
        for (const upstream of upstreams) upstream.destroy();
      });
    }
    return closePromise;
  } };
}
