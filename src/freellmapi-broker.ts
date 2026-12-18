import { chmodSync, lstatSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { FreeLLMAPIAdapter } from './freellmapi-adapter.js';

const MAX_REQUEST_BYTES = 256 * 1024;
const HEADER_TIMEOUT_MS = 3_000;
const BODY_TIMEOUT_MS = 5_000;
const MAX_ACTIVE_REQUESTS = 4;
const ALLOWED_PATHS = new Set(['/v1/chat/completions', '/v1/responses']);

export interface FreeLLMAPIBroker {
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
 * Trusted host-side Unix-domain-socket HTTP broker backed by FreeLLMAPIAdapter.
 *
 * Isolates real credentials and DurableRequestBudget on the host: the untrusted
 * worker inside PrivateNetwork=yes / bwrap --unshare-net cannot reach host
 * 127.0.0.1:31415 directly and never sees FREELLMAPI_API_KEY. Any authorization
 * header sent by the worker is ignored.
 */
export async function startFreeLLMAPIBroker(
  socketPath: string,
  adapter: FreeLLMAPIAdapter
): Promise<FreeLLMAPIBroker> {
  validatePrivateSocketPath(socketPath);

  try { rmSync(socketPath, { force: true }); } catch { /* ignore */ }

  const sockets = new Set<Socket>();
  const abortControllers = new Set<AbortController>();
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
    const ac = new AbortController();
    abortControllers.add(ac);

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
      abortControllers.delete(ac);
      ac.abort();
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
      const body = new Uint8Array(Buffer.concat(chunks));
      void adapter.relay('POST', requestPath, body, ac.signal).then(
        reply => {
          if (done || res.destroyed) return;
          const headers: Record<string, string> = {
            'content-type': reply.contentType,
            connection: 'close',
          };
          if (reply.status === 429 && reply.retryAfterMs !== undefined) {
            headers['retry-after'] = String(Math.ceil(reply.retryAfterMs / 1000));
          }
          res.writeHead(reply.status, headers);
          res.end(Buffer.from(reply.body));
          finish();
        },
        () => {
          fail(res, 502, 'Upstream provider error');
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
      for (const ac of abortControllers) ac.abort();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
      try { rmSync(socketPath, { force: true }); } catch { /* ignore */ }
    },
  };
}
