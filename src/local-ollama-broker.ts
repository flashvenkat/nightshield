import { chmodSync, lstatSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { LocalOllamaRelay } from './local-ollama-relay.js';
import { adaptOllamaToolResponse } from './ollama-tool-adapter.js';

const MAX_REQUEST_BYTES = 256 * 1024;
const HEADER_TIMEOUT_MS = 3_000;
const BODY_TIMEOUT_MS = 5_000;
const MAX_ACTIVE_REQUESTS = 2;
const ALLOWED_PATHS = new Set(['/api/show', '/api/chat']);

export interface LocalOllamaBroker {
  readonly socketPath: string;
  close(): Promise<void>;
}

function validatePrivateSocketPath(socketPath: string): void {
  if (process.platform !== 'linux' || !isAbsolute(socketPath) || resolve(socketPath) !== socketPath || socketPath.includes('\0')) {
    throw new Error('Absolute Linux socket path required');
  }
  const dir = dirname(socketPath);
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o7777) !== 0o700 ||
      typeof process.getuid !== 'function' || stat.uid !== process.getuid()) {
    throw new Error('Private 0700 socket directory owned by current user required');
  }
}

/**
 * Trusted host-side Unix-domain-socket HTTP broker backed by LocalOllamaRelay.
 *
 * Allows an isolated Tirion worker inside PrivateNetwork=yes / bwrap --unshare-net
 * to reach only the caller's bounded local Ollama instance (/api/show and /api/chat)
 * with zero external network access and zero cloud fallback.
 */
export async function startLocalOllamaBroker(
  socketPath: string,
  relay: LocalOllamaRelay
): Promise<LocalOllamaBroker> {
  validatePrivateSocketPath(socketPath);
  try { rmSync(socketPath, { force: true }); } catch { /* ignore */ }

  const sockets = new Set<Socket>();
  let active = 0;
  let closing = false;

  const fail = (res: ServerResponse, status: number, message: string) => {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ error: message }));
    } else if (!res.destroyed) {
      res.destroy();
    }
  };

  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    const socket = req.socket as Socket & { headerTimer?: NodeJS.Timeout; handled?: boolean };
    if (socket.handled) {
      socket.destroy();
      return;
    }
    socket.handled = true;
    if (socket.headerTimer) clearTimeout(socket.headerTimer);

    if (!closing && req.method === 'GET' && req.url === '/api/ps') {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end('{"models":[]}');
      return;
    }

    const contentLengthHeader = req.headers['content-length'];
    const length = typeof contentLengthHeader === 'string' && /^(0|[1-9][0-9]*)$/.test(contentLengthHeader)
      ? Number(contentLengthHeader)
      : Number.NaN;

    if (closing || req.method !== 'POST' || !req.url || !ALLOWED_PATHS.has(req.url) ||
        req.headers['content-type']?.toLowerCase().split(';')[0]?.trim() !== 'application/json' ||
        !Number.isSafeInteger(length) || length <= 0) {
      fail(res, 400, 'Bad request');
      return;
    }
    if (length > MAX_REQUEST_BYTES) {
      fail(res, 413, 'Payload too large');
      return;
    }
    if (active >= MAX_ACTIVE_REQUESTS) {
      fail(res, 503, 'Broker busy');
      return;
    }

    active++;
    let done = false;

    const bodyTimer = setTimeout(() => {
      fail(res, 408, 'Request body timeout');
      finish();
      req.destroy();
    }, BODY_TIMEOUT_MS);

    const finish = () => {
      if (done) return;
      done = true;
      active--;
      clearTimeout(bodyTimer);
    };

    res.on('close', finish);
    req.on('error', finish);
    req.on('aborted', finish);

    const chunks: Buffer[] = [];
    let received = 0;

    req.on('data', (chunk: Buffer) => {
      if (done) return;
      received += chunk.length;
      if (received > length || received > MAX_REQUEST_BYTES) {
        fail(res, 413, 'Payload too large');
        finish();
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      clearTimeout(bodyTimer);
      if (done) return;
      if (received !== length) {
        fail(res, 400, 'Content-Length mismatch');
        finish();
        return;
      }
      const requestPath = req.url!;
      const rawBody = Buffer.concat(chunks);
      let parsedRequest: Record<string, unknown> | undefined;
      let hasTools = false;
      let wantsStream = false;
      if (requestPath === '/api/chat') {
        try {
          const parsed = JSON.parse(rawBody.toString('utf8'));
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            parsedRequest = parsed as Record<string, unknown>;
            hasTools = Array.isArray(parsedRequest.tools) && parsedRequest.tools.length > 0;
            wantsStream = parsedRequest.stream !== false;
          }
        } catch { /* LocalOllamaRelay will reject malformed JSON */ }
      }
      let upstreamBody = rawBody;
      if (requestPath === '/api/chat' && parsedRequest) {
        const clamped: Record<string, unknown> = { ...parsedRequest };
        if (hasTools && wantsStream) {
          clamped.stream = false;
        }
        if (typeof clamped.options === 'object' && clamped.options !== null && !Array.isArray(clamped.options)) {
          const opts = { ...(clamped.options as Record<string, unknown>) };
          if (typeof opts.num_ctx === 'number' && opts.num_ctx > 16_384) {
            opts.num_ctx = 16_384;
          }
          if (typeof opts.num_predict === 'number' && opts.num_predict > 4_096) {
            opts.num_predict = 4_096;
          }
          clamped.options = opts;
        }
        upstreamBody = Buffer.from(JSON.stringify(clamped));
      }
      void relay.relay('POST', requestPath, upstreamBody).then(
        reply => {
          if (done || res.destroyed) return;
          if (hasTools && parsedRequest) {
            try {
              const parsedReply = JSON.parse(reply.toString('utf8')) as Record<string, unknown>;
              const adapted = adaptOllamaToolResponse(parsedRequest, parsedReply);
              if (wantsStream) {
                res.writeHead(200, { 'content-type': 'application/x-ndjson', connection: 'close' });
                res.end(`${JSON.stringify({ ...adapted, done: true })}\n`);
              } else {
                res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
                res.end(JSON.stringify(adapted));
              }
              finish();
              return;
            } catch {
              fail(res, 422, 'Invalid or unauthorized tool call in model response');
              finish();
              return;
            }
          }
          res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
          res.end(reply);
          finish();
        },
        () => {
          fail(res, 502, 'Local Ollama relay error');
          finish();
        }
      );
    });
  });

  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const timer = setTimeout(() => socket.destroy(), HEADER_TIMEOUT_MS);
    (socket as Socket & { headerTimer?: NodeJS.Timeout }).headerTimer = timer;
    socket.on('close', () => clearTimeout(timer));
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(socketPath, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  chmodSync(socketPath, 0o600);

  return {
    socketPath,
    async close() {
      closing = true;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
      try { rmSync(socketPath, { force: true }); } catch { /* ignore */ }
    },
  };
}
