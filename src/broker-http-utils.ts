import { chmodSync, lstatSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { dirname, isAbsolute, resolve } from 'node:path';

export type BrokerSocket = Socket & { headerTimer?: NodeJS.Timeout; handled?: boolean };

/**
 * Validates that a Linux Unix domain socket path is absolute, canonical, and
 * resides inside a private 0700 directory owned by the current user.
 */
export function validatePrivateSocketPath(socketPath: string): void {
  if (
    process.platform !== 'linux' ||
    !isAbsolute(socketPath) ||
    resolve(socketPath) !== socketPath ||
    socketPath.includes('\0')
  ) {
    throw new Error('Absolute Linux socket path required');
  }
  const dir = dirname(socketPath);
  const stat = lstatSync(dir);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o7777) !== 0o700 ||
    typeof process.getuid !== 'function' ||
    stat.uid !== process.getuid()
  ) {
    throw new Error('Private 0700 socket directory owned by current user required');
  }
}

/**
 * Sends a single JSON error response and closes the connection, or destroys
 * the response stream if headers were already sent.
 */
export function sendBrokerJsonError(res: ServerResponse, status: number, payload: unknown): void {
  if (!res.headersSent && !res.destroyed) {
    res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify(payload));
  } else if (!res.destroyed) {
    res.destroy();
  }
}

/**
 * Enforces one-request-per-connection and clears the header timeout on a broker
 * socket; returns null if the socket was already handled and destroyed.
 */
export function prepareBrokerRequestSocket(req: IncomingMessage): BrokerSocket | null {
  const socket = req.socket as BrokerSocket;
  if (socket.handled) {
    socket.destroy();
    return null;
  }
  socket.handled = true;
  if (socket.headerTimer) clearTimeout(socket.headerTimer);
  return socket;
}

/**
 * Parses a positive safe integer Content-Length for an application/json request,
 * returning Number.NaN if missing, malformed, or not JSON.
 */
export function parsePositiveJsonContentLength(req: IncomingMessage): number {
  if (req.headers['content-type']?.toLowerCase().split(';')[0]?.trim() !== 'application/json') {
    return Number.NaN;
  }
  const contentLengthHeader = req.headers['content-length'];
  const length =
    typeof contentLengthHeader === 'string' && /^(0|[1-9][0-9]*)$/.test(contentLengthHeader)
      ? Number(contentLengthHeader)
      : Number.NaN;
  return Number.isSafeInteger(length) && length > 0 ? length : Number.NaN;
}

/**
 * Tracks active broker sockets and enforces per-connection header timeouts.
 */
export function attachBrokerSocketLifecycle(
  server: Server,
  sockets: Set<Socket>,
  headerTimeoutMs: number
): void {
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const timer = setTimeout(() => socket.destroy(), headerTimeoutMs);
    (socket as BrokerSocket).headerTimer = timer;
    socket.on('close', () => clearTimeout(timer));
  });
}

/**
 * Binds an HTTP server to a private Unix domain socket with 0600 permissions.
 */
export async function listenOnPrivateUnixSocket(server: Server, socketPath: string): Promise<void> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(socketPath, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  chmodSync(socketPath, 0o600);
}
