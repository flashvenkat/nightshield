import { createServer, request, type RequestListener, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { LocalOllamaRelay } from '../src/local-ollama-relay.js';
import { startLocalOllamaBroker, type LocalOllamaBroker } from '../src/local-ollama-broker.js';

const servers: Server[] = [];
const brokers: LocalOllamaBroker[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(brokers.splice(0).map(b => b.close()));
  await Promise.all(servers.splice(0).map(s => new Promise<void>(r => { s.closeAllConnections(); s.close(() => r()); })));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function privateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ns-ollama-broker-'));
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

function udsPost(socketPath: string, path: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath,
      method: 'POST',
      path,
      headers: {
        host: 'localhost',
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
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

it('forwards bounded /api/chat and /api/show requests over UDS to LocalOllamaRelay', async () => {
  const port = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ path: req.url }));
  });
  const relay = new LocalOllamaRelay(port, 2);
  const broker = await startLocalOllamaBroker(join(privateDir(), 'ollama.sock'), relay);
  brokers.push(broker);

  const show = await udsPost(
    broker.socketPath,
    '/api/show',
    JSON.stringify({ model: 'qwen2.5-coder:7b-instruct-q4_K_M' })
  );
  expect(show.status).toBe(200);
  expect(JSON.parse(show.body)).toEqual({ path: '/api/show' });

  const chat = await udsPost(
    broker.socketPath,
    '/api/chat',
    JSON.stringify({ model: 'qwen2.5-coder:7b-instruct-q4_K_M', messages: [{ role: 'user', content: 'hi' }] })
  );
  expect(chat.status).toBe(200);
  expect(JSON.parse(chat.body)).toEqual({ path: '/api/chat' });
});

it('rejects disallowed Ollama endpoints like /api/pull without touching upstream', async () => {
  let calls = 0;
  const port = await listen((_req, res) => { calls++; res.writeHead(200).end('{}'); });
  const relay = new LocalOllamaRelay(port, 2);
  const broker = await startLocalOllamaBroker(join(privateDir(), 'ollama.sock'), relay);
  brokers.push(broker);

  const pull = await udsPost(broker.socketPath, '/api/pull', '{"model":"qwen2.5-coder:7b-instruct-q4_K_M"}');
  expect(pull.status).toBe(400);
  expect(calls).toBe(0);
});

it('adapts valid tool calls and rejects unauthorized tool calls in a full tool-response cycle', async () => {
  let step = 0;
  const port = await listen((_req, res) => {
    step++;
    if (step === 1) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        model: 'qwen2.5-coder:7b-instruct-q4_K_M',
        message: { role: 'assistant', content: '{"name":"read_file","arguments":{"path":"src/status.ts"}}' },
        done: true,
      }));
      return;
    }
    if (step === 2) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        model: 'qwen2.5-coder:7b-instruct-q4_K_M',
        message: { role: 'assistant', content: 'Fixed the duplicate branch.' },
        done: true,
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      model: 'qwen2.5-coder:7b-instruct-q4_K_M',
      message: { role: 'assistant', content: '{"name":"exec_shell","arguments":{"cmd":"id"}}' },
      done: true,
    }));
  });

  const relay = new LocalOllamaRelay(port, 3);
  const broker = await startLocalOllamaBroker(join(privateDir(), 'ollama-tools.sock'), relay);
  brokers.push(broker);

  const tools = [{
    type: 'function',
    function: {
      name: 'read_file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    },
  }];

  const turn1 = await udsPost(broker.socketPath, '/api/chat', JSON.stringify({
    model: 'qwen2.5-coder:7b-instruct-q4_K_M',
    stream: false,
    messages: [{ role: 'user', content: 'Fix src/status.ts' }],
    tools,
  }));
  expect(turn1.status).toBe(200);
  expect(JSON.parse(turn1.body).message.tool_calls).toEqual([
    { function: { name: 'read_file', arguments: { path: 'src/status.ts' } } },
  ]);

  const turn2 = await udsPost(broker.socketPath, '/api/chat', JSON.stringify({
    model: 'qwen2.5-coder:7b-instruct-q4_K_M',
    stream: false,
    messages: [
      { role: 'user', content: 'Fix src/status.ts' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'src/status.ts' } } }] },
      { role: 'tool', content: 'export const x = 1;' },
    ],
    tools,
  }));
  expect(turn2.status).toBe(200);
  expect(JSON.parse(turn2.body).message.content).toBe('Fixed the duplicate branch.');

  const badTurn = await udsPost(broker.socketPath, '/api/chat', JSON.stringify({
    model: 'qwen2.5-coder:7b-instruct-q4_K_M',
    stream: false,
    messages: [{ role: 'user', content: 'Run shell' }],
    tools,
  }));
  expect(badTurn.status).toBe(422);
});
