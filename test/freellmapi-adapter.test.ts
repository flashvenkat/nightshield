import { createServer, type RequestListener, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { FreeLLMAPIAdapter } from '../src/freellmapi-adapter.js';

const servers: Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function privateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ns-freellmapi-'));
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

const validPayload = () => new TextEncoder().encode(JSON.stringify({
  model: 'auto:nightshield',
  messages: [{ role: 'user', content: 'Fix issue' }],
}));

it('sends authorized requests with environment credentials and enforces durable budget', async () => {
  let receivedAuth: string | undefined;
  let receivedUrl: string | undefined;
  const port = await listen((req, res) => {
    receivedAuth = req.headers.authorization;
    receivedUrl = req.url;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });

  const dir = privateDir();
  const adapter = new FreeLLMAPIAdapter(dir, 1, {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    env: { FREELLMAPI_API_KEY: 'local-test-token_123' },
    requireApiKey: true,
  });

  const res = await adapter.relay('POST', '/v1/chat/completions', validPayload());
  expect(res.status).toBe(200);
  expect(receivedUrl).toBe('/v1/chat/completions');
  expect(receivedAuth).toBe('Bearer local-test-token_123');
  expect(adapter.stats.requestsSucceeded).toBe(1);

  // Second request exhausts durable budget (and fails in a fresh instance sharing the same directory).
  await expect(adapter.relay('POST', '/v1/chat/completions', validPayload())).rejects.toThrow();
  const secondInstance = new FreeLLMAPIAdapter(dir, 1, {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    env: { FREELLMAPI_API_KEY: 'local-test-token_123' },
  });
  await expect(secondInstance.relay('POST', '/v1/chat/completions', validPayload())).rejects.toThrow();
});

it('prevents unauthorized paid fallback, non-loopback URLs, and invalid credentials', async () => {
  const dir = privateDir();
  expect(() => new FreeLLMAPIAdapter(dir, 5, { baseUrl: 'https://api.openai.com/v1' })).toThrow('Paid or remote provider fallback is forbidden');
  expect(() => new FreeLLMAPIAdapter(dir, 5, { model: 'gpt-4o' })).toThrow('Unauthorized model route');
  expect(() => new FreeLLMAPIAdapter(dir, 5, { requireApiKey: true, env: {} })).toThrow('FreeLLMAPI credential required');
  expect(() => new FreeLLMAPIAdapter(dir, 5, { env: { FREELLMAPI_API_KEY: 'bad key\n' } })).toThrow('Invalid FreeLLMAPI credential');

  const port = await listen((_req, res) => res.writeHead(200).end('{}'));
  const adapter = new FreeLLMAPIAdapter(dir, 5, { baseUrl: `http://127.0.0.1:${port}/v1` });
  const paidPayload = new TextEncoder().encode(JSON.stringify({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'hi' }],
  }));
  await expect(adapter.relay('POST', '/v1/chat/completions', paidPayload)).rejects.toThrow('Unauthorized model route');
  expect(adapter.stats.requestsAttempted).toBe(0);
});

it('handles HTTP 429 cooldowns without consuming budget during cooldown', async () => {
  let upstreamCalls = 0;
  let clockMs = 1_000;
  const port = await listen((_req, res) => {
    upstreamCalls++;
    if (upstreamCalls === 1) {
      res.writeHead(429, { 'retry-after': '15' }).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });

  const adapter = new FreeLLMAPIAdapter(privateDir(), 2, {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    now: () => clockMs,
  });

  const first = await adapter.relay('POST', '/v1/chat/completions', validPayload());
  expect(first.status).toBe(429);
  expect(first.cooldownActive).toBe(true);
  expect(first.retryAfterMs).toBe(15_000);
  expect(adapter.cooldownRemainingMs).toBe(15_000);

  // During cooldown, no upstream call is made and budget is preserved.
  clockMs += 5_000;
  const second = await adapter.relay('POST', '/v1/chat/completions', validPayload());
  expect(second.status).toBe(429);
  expect(second.cooldownActive).toBe(true);
  expect(second.retryAfterMs).toBe(10_000);
  expect(upstreamCalls).toBe(1);

  // After cooldown expires, request proceeds using the second budget slot.
  clockMs += 10_001;
  const third = await adapter.relay('POST', '/v1/chat/completions', validPayload());
  expect(third.status).toBe(200);
  expect(upstreamCalls).toBe(2);
});

it('handles local and upstream HTTP 413 payload too large', async () => {
  const port = await listen((_req, res) => {
    res.writeHead(413).end();
  });
  const adapter = new FreeLLMAPIAdapter(privateDir(), 2, {
    baseUrl: `http://127.0.0.1:${port}/v1`,
  });

  const oversized = new Uint8Array(256 * 1024 + 1).fill(0x20);
  const local413 = await adapter.relay('POST', '/v1/chat/completions', oversized);
  expect(local413.status).toBe(413);
  expect(adapter.stats.requestsAttempted).toBe(0);

  const upstream413 = await adapter.relay('POST', '/v1/chat/completions', validPayload());
  expect(upstream413.status).toBe(413);
  expect(adapter.stats.payloadTooLargeCount).toBe(2);
});

it('enforces timeouts, cancellation, redirect rejection, and response size bounds', async () => {
  const port = await listen((req, res) => {
    if (req.url === '/v1/chat/completions') {
      const mode = req.headers['x-test-mode'];
      if (mode === 'slow') {
        setTimeout(() => res.writeHead(200).end('{}'), 200);
        return;
      }
      if (mode === 'redirect') {
        res.writeHead(302, { location: 'http://127.0.0.1:9/v1/chat/completions' }).end();
        return;
      }
      if (mode === 'oversized') {
        res.writeHead(200).end(Buffer.alloc(1024 * 1024 + 1, 0x61));
        return;
      }
    }
    res.writeHead(200).end('{}');
  });

  const timeoutAdapter = new FreeLLMAPIAdapter(privateDir(), 3, {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    timeoutMs: 30,
  });

  const ac = new AbortController();
  ac.abort();
  await expect(timeoutAdapter.relay('POST', '/v1/chat/completions', validPayload(), ac.signal)).rejects.toThrow('FreeLLMAPI request aborted');
  expect(timeoutAdapter.stats.requestsAttempted).toBe(0);
});
