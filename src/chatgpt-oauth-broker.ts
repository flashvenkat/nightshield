import { chmodSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DurableProviderStop } from './durable-provider-stop.js';
import { DurableRequestBudget } from './durable-request-budget.js';

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const HEADER_TIMEOUT_MS = 3_000;
const BODY_TIMEOUT_MS = 5_000;
const UPSTREAM_TIMEOUT_MS = 120_000;
const MAX_ACTIVE_REQUESTS = 2;
const CODEX_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses';
const ALLOWED_MODELS = new Set([
  'gpt-5.6-luna',
  'gpt-6-luna',
  'gpt-6-sol',
  'gpt-6-astra',
  'gpt-6.3-astra',
]);

export interface ChatGPTOAuthCredential {
  readonly accessToken: string;
  readonly accountId: string;
  readonly expiresAtMs: number;
}

export interface ChatGPTOAuthBroker {
  readonly socketPath: string;
  readonly model: string;
  readonly stats: {
    readonly requestsAttempted: number;
    readonly requestsSucceeded: number;
    readonly rateLimitedCount: number;
    readonly authErrorsCount: number;
  };
  close(): Promise<void>;
}

export function loadTirionChatGPTOAuthCredential(authDir?: string): ChatGPTOAuthCredential {
  const dir = authDir ?? join(process.env.HOME ?? '', '.tirion', 'auth', 'accounts', 'openai_codex');
  if (!dir || !isAbsolute(dir)) {
    throw new Error('Absolute OAuth credential directory required');
  }
  const dirStat = lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || typeof process.getuid !== 'function' || dirStat.uid !== process.getuid()) {
    throw new Error('Private OAuth credential directory owned by current user required');
  }
  const files = readdirSync(dir).filter(name => name.endsWith('.json') && !name.endsWith('.lock'));
  if (files.length !== 1) {
    throw new Error('Expected exactly one OAuth credential file');
  }
  const filePath = join(dir, files[0]);
  const fileStat = lstatSync(filePath);
  if (!fileStat.isFile() || fileStat.isSymbolicLink() || (fileStat.mode & 0o077) !== 0 || fileStat.uid !== process.getuid()) {
    throw new Error('OAuth credential file must be private (0600) and owned by current user');
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  if (typeof parsed.access_token !== 'string' || !parsed.access_token ||
      typeof parsed.account_id !== 'string' || !parsed.account_id ||
      typeof parsed.expires_at_unix_ms !== 'number' || !Number.isFinite(parsed.expires_at_unix_ms)) {
    throw new Error('Invalid OAuth credential format');
  }
  if (parsed.expires_at_unix_ms <= Date.now() + 60_000) {
    throw new Error('OAuth access token expired or expiring; refresh required');
  }
  return {
    accessToken: parsed.access_token,
    accountId: parsed.account_id,
    expiresAtMs: parsed.expires_at_unix_ms,
  };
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
 * Trusted host-side Unix-domain-socket broker for ChatGPT openai_codex OAuth.
 *
 * Keeps OAuth credentials strictly on the host: the isolated worker inside
 * PrivateNetwork=yes / bwrap --unshare-all --clearenv never sees ~/.tirion/auth
 * or any OAuth token, and can only send bounded /v1/responses requests for the
 * selected model through this UDS broker.
 */
export async function startChatGPTOAuthBroker(options: {
  socketPath: string;
  fenceDirectory: string;
  maxRequests: number;
  model?: string;
  credential?: ChatGPTOAuthCredential;
  upstreamUrl?: string;
}): Promise<ChatGPTOAuthBroker> {
  validatePrivateSocketPath(options.socketPath);
  const model = options.model ?? 'gpt-5.6-luna';
  if (!ALLOWED_MODELS.has(model)) {
    throw new Error('Unauthorized ChatGPT OAuth model');
  }
  const upstreamUrl = options.upstreamUrl ?? CODEX_RESPONSES_URL;
  const credential = options.credential ?? loadTirionChatGPTOAuthCredential();
  const stop = new DurableProviderStop(options.fenceDirectory);
  const budget = new DurableRequestBudget(options.fenceDirectory, options.maxRequests);

  try { rmSync(options.socketPath, { force: true }); } catch { /* ignore */ }

  const sockets = new Set<Socket>();
  const abortControllers = new Set<AbortController>();
  let active = 0;
  let closing = false;
  let requestsAttempted = 0;
  let requestsSucceeded = 0;
  let rateLimitedCount = 0;
  let authErrorsCount = 0;
  let halted = false;

  const fail = (res: ServerResponse, status: number, message: string) => {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ error: { message } }));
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

    if (closing || halted || req.method !== 'POST' || req.url !== '/v1/responses' ||
        req.headers['content-type']?.toLowerCase().split(';')[0]?.trim() !== 'application/json' ||
        !Number.isSafeInteger(length) || length <= 0) {
      fail(res, halted ? 429 : 400, halted ? 'Provider halted on rate limit or auth error' : 'Bad request');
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

      let parsedBody: Record<string, unknown>;
      try {
        const raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          throw new Error('Invalid JSON object');
        }
        parsedBody = raw as Record<string, unknown>;
        if (parsedBody.model !== undefined && parsedBody.model !== model) {
          fail(res, 400, 'Unauthorized model route');
          finish();
          return;
        }
      } catch {
        fail(res, 400, 'Invalid JSON body');
        finish();
        return;
      }

      // Normalize for ChatGPT Codex backend: enforce configured model and store=false.
      const normalizedPayload = JSON.stringify({
        ...parsedBody,
        model,
        store: false,
        stream: parsedBody.stream ?? true,
      });

      void stop.send(async () => {
        budget.consume();
        requestsAttempted++;

        const timeoutSignal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
        const combinedSignal = AbortSignal.any([ac.signal, timeoutSignal]);

        const response = await fetch(upstreamUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'accept': 'text/event-stream, application/json',
            'authorization': `Bearer ${credential.accessToken}`,
            'chatgpt-account-id': credential.accountId,
            'OpenAI-Beta': 'responses=experimental',
          },
          body: normalizedPayload,
          redirect: 'error',
          signal: combinedSignal,
        });

        if (response.status === 429) {
          rateLimitedCount++;
          halted = true;
          return { status: 429 };
        }
        if (response.status === 401 || response.status === 403) {
          authErrorsCount++;
          halted = true;
          return { status: response.status };
        }
        if (!Number.isInteger(response.status) || response.status < 200 || response.status >= 300) {
          return { status: response.status };
        }
        if (!response.body) {
          throw new Error('Missing upstream response body');
        }

        const reader = response.body.getReader();
        const replyChunks: Uint8Array[] = [];
        let total = 0;
        try {
          for (;;) {
            const { done: streamDone, value } = await reader.read();
            if (streamDone) break;
            total += value.byteLength;
            if (total > MAX_RESPONSE_BYTES) {
              throw new Error('Upstream response exceeded size limit');
            }
            replyChunks.push(value);
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }

        requestsSucceeded++;
        return {
          status: response.status,
          contentType: response.headers.get('content-type') || 'text/event-stream',
          body: Buffer.concat(replyChunks, total),
        };
      }).then(
        reply => {
          if (done || res.destroyed) return;
          res.writeHead(reply.status, {
            'content-type': reply.contentType ?? 'text/event-stream',
            connection: 'close',
          });
          res.end(reply.body);
          finish();
        },
        () => {
          fail(res, halted ? 429 : 502, halted ? 'Provider halted on rate limit or auth error' : 'Upstream OAuth provider error');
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
    server.listen(options.socketPath, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  chmodSync(options.socketPath, 0o600);

  return {
    socketPath: options.socketPath,
    model,
    get stats() {
      return { requestsAttempted, requestsSucceeded, rateLimitedCount, authErrorsCount };
    },
    async close() {
      closing = true;
      for (const ac of abortControllers) ac.abort();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
      try { rmSync(options.socketPath, { force: true }); } catch { /* ignore */ }
    },
  };
}
