import { createServer, request, type RequestListener, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { FreeLLMAPIAdapter } from '../src/freellmapi-adapter.js';
import { startFreeLLMAPIBroker, type FreeLLMAPIBroker } from '../src/freellmapi-broker.js';

const servers: Server[] = [];
const brokers: FreeLLMAPIBroker[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(brokers.splice(0).map(b => b.close()));
  await Promise.all(servers.splice(0).map(s => new Promise<void>(r => { s.closeAllConnections(); s.close(() => r()); })));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function privateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ns-broker-'));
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

it('forwards bounded requests over UDS, strips worker auth, and injects host credentials', async () => {
  let receivedAuth: string | undefined;
  const port = await listen((req, res) => {
    receivedAuth = req.headers.authorization;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
  });

  const fenceDir = privateDir();
  const socketDir = privateDir();
  const adapter = new FreeLLMAPIAdapter(fenceDir, 2, {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    env: { FREELLMAPI_API_KEY: 'host-secret-key' },
    requireApiKey: true,
  });

  const broker = await startFreeLLMAPIBroker(join(socketDir, 'freellmapi.sock'), adapter);
  brokers.push(broker);

  const reply = await udsPost(
    broker.socketPath,
    '/v1/chat/completions',
    JSON.stringify({ model: 'auto:nightshield', messages: [{ role: 'user', content: 'hi' }] }),
    { authorization: 'Bearer untrusted-worker-token' }
  );

  expect(reply.status).toBe(200);
  expect(JSON.parse(reply.body)).toEqual({ ok: true });
  expect(receivedAuth).toBe('Bearer host-secret-key');
});

it('rejects disallowed paths and paid model routes without hitting upstream', async () => {
  let upstreamCalls = 0;
  const port = await listen((_req, res) => { upstreamCalls++; res.writeHead(200).end('{}'); });
  const adapter = new FreeLLMAPIAdapter(privateDir(), 2, { baseUrl: `http://127.0.0.1:${port}/v1` });
  const broker = await startFreeLLMAPIBroker(join(privateDir(), 'freellmapi.sock'), adapter);
  brokers.push(broker);

  const badPath = await udsPost(broker.socketPath, '/v1/embeddings', '{"input":"x"}');
  expect(badPath.status).toBe(400);

  const paidModel = await udsPost(
    broker.socketPath,
    '/v1/chat/completions',
    JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] })
  );
  expect(paidModel.status).toBe(502);
  expect(upstreamCalls).toBe(0);
});
