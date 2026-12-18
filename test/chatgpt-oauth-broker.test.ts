import { createServer, request, type RequestListener, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { startChatGPTOAuthBroker, type ChatGPTOAuthBroker } from '../src/chatgpt-oauth-broker.js';

const servers: Server[] = [];
const brokers: ChatGPTOAuthBroker[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(brokers.splice(0).map(b => b.close()));
  await Promise.all(servers.splice(0).map(s => new Promise<void>(r => { s.closeAllConnections(); s.close(() => r()); })));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function privateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ns-oauth-broker-'));
  dirs.push(dir);
  return dir;
}

async function listen(handler: RequestListener): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test listener');
  return address.port;
}

function udsPost(socketPath: string, path: string, body: string, extraHeaders: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath,
      method: 'POST',
      path,
      headers: {
        host: 'localhost',
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
        ...extraHeaders,
      },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

it('injects host OAuth credentials, enforces budget, and strips worker auth', async () => {
  let receivedAuth: string | undefined;
  let receivedAccount: string | string[] | undefined;
  const port = await listen((req, res) => {
    receivedAuth = req.headers.authorization;
    receivedAccount = req.headers['chatgpt-account-id'];
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {"type":"response.completed"}\n\n');
  });

  const broker = await startChatGPTOAuthBroker({
    socketPath: join(privateDir(), 'oauth.sock'),
    fenceDirectory: privateDir(),
    maxRequests: 1,
    model: 'gpt-5.6-luna',
    upstreamUrl: `http://127.0.0.1:${port}/backend-api/codex/responses`,
    credential: {
      accessToken: 'host-oauth-token-secret',
      accountId: 'acct-123',
      expiresAtMs: Date.now() + 3_600_000,
    },
  });
  brokers.push(broker);

  const ok = await udsPost(
    broker.socketPath,
    '/v1/responses',
    JSON.stringify({ model: 'gpt-5.6-luna', input: 'hi' }),
    { authorization: 'Bearer worker-fake-token' }
  );
  expect(ok.status).toBe(200);
  expect(receivedAuth).toBe('Bearer host-oauth-token-secret');
  expect(receivedAccount).toBe('acct-123');
  expect(broker.stats.requestsSucceeded).toBe(1);

  // Second request exceeds budget of 1.
  const overBudget = await udsPost(
    broker.socketPath,
    '/v1/responses',
    JSON.stringify({ model: 'gpt-5.6-luna', input: 'hi again' })
  );
  expect(overBudget.status).toBe(502);
});

it('halts immediately on upstream 429 rate limit without retrying', async () => {
  let upstreamCalls = 0;
  const port = await listen((_req, res) => {
    upstreamCalls++;
    res.writeHead(429).end();
  });

  const broker = await startChatGPTOAuthBroker({
    socketPath: join(privateDir(), 'oauth-429.sock'),
    fenceDirectory: privateDir(),
    maxRequests: 5,
    model: 'gpt-5.6-luna',
    upstreamUrl: `http://127.0.0.1:${port}/backend-api/codex/responses`,
    credential: {
      accessToken: 'host-oauth-token-secret',
      accountId: 'acct-123',
      expiresAtMs: Date.now() + 3_600_000,
    },
  });
  brokers.push(broker);

  const first = await udsPost(broker.socketPath, '/v1/responses', JSON.stringify({ model: 'gpt-5.6-luna', input: 'hi' }));
  expect(first.status).toBe(429);
  expect(broker.stats.rateLimitedCount).toBe(1);

  const second = await udsPost(broker.socketPath, '/v1/responses', JSON.stringify({ model: 'gpt-5.6-luna', input: 'hi2' }));
  expect(second.status).toBe(429);
  expect(upstreamCalls).toBe(1);
});
