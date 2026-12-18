import { createServer, type RequestListener, type Server } from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { LocalOllamaRelay } from '../src/local-ollama-relay.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});
const model = 'qwen2.5-coder:7b-instruct-q4_K_M';
const body = Buffer.from(JSON.stringify({ model, messages: [{ role: 'user', content: 'synthetic' }] }));

async function listen(handler: RequestListener): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test listener');
  return address.port;
}

it('sends normalized requests only to a loopback listener and enforces its budget', async () => {
  const received: unknown[] = [];
  const port = await listen((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200).end('synthetic');
    });
  });
  const relay = new LocalOllamaRelay(port, 1);
  await expect(relay.relay('POST', '/api/chat', body)).resolves.toEqual(Buffer.from('synthetic'));
  expect(received).toMatchObject([{ model, options: { num_predict: 4096 }, keep_alive: 0 }]);
  await expect(relay.relay('POST', '/api/chat', body)).rejects.toThrow('Local relay unavailable');
});

it('rejects disallowed requests before network access and preserves the budget', async () => {
  let calls = 0;
  const port = await listen((_req, res) => { calls++; res.writeHead(200).end('{}'); });
  const relay = new LocalOllamaRelay(port, 1);
  await expect(relay.relay('POST', '/api/pull', body)).rejects.toThrow('Ollama request rejected');
  expect(calls).toBe(0);
  await expect(relay.relay('POST', '/api/show', Buffer.from(JSON.stringify({ model })))).resolves.toEqual(Buffer.from('{}'));
  expect(calls).toBe(1);
});

it('allows only one in-flight request without consuming the budget for a rejected concurrent call', async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const port = await listen((_req, res) => {
    entered();
    void gate.then(() => res.writeHead(200).end('{}'));
  });
  const relay = new LocalOllamaRelay(port, 2);
  const first = relay.relay('POST', '/api/chat', body);
  await started;
  await expect(relay.relay('POST', '/api/chat', body)).rejects.toThrow('Local relay unavailable');
  release();
  await first;
  await expect(relay.relay('POST', '/api/chat', body)).resolves.toEqual(Buffer.from('{}'));
});

it('rejects redirects, oversized responses and interrupted responses', async () => {
  for (const mode of ['redirect', 'oversized', 'interrupted'] as const) {
    const port = await listen((_req, res) => {
      if (mode === 'redirect') res.writeHead(302, { location: 'https://example.invalid/' }).end();
      else if (mode === 'oversized') res.writeHead(200).end(Buffer.alloc(1024 * 1024 + 1));
      else { res.writeHead(200); res.write('partial'); res.socket?.destroy(); }
    });
    await expect(new LocalOllamaRelay(port, 1).relay('POST', '/api/chat', body)).rejects.toThrow('Local relay request failed');
  }
});

it('rejects invalid configuration', () => {
  for (const [port, budget] of [[0, 1], [65536, 1], [1, 0], [1, 101]]) {
    expect(() => new LocalOllamaRelay(port, budget)).toThrow('Invalid local relay configuration');
  }
});
