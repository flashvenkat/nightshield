// Run only in a disposable network-none container; no real credentials or provider calls.
import { request } from 'node:http';
import { startProviderBridge, PROVIDER_BRIDGE_PLACEHOLDER } from './bridge.mjs';
import { startProviderIpc } from './ipc.mjs';

const path = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
const socketPath = '/work/relay.sock';
const port = 43921;
const payload = Buffer.from('{"contents":[]}');
const expected = Buffer.from('data: {"mock":true}\n\n');
let seen = false;
const ipc = await startProviderIpc({ async relay(method, route, body) {
  if (method !== 'POST' || route !== path || !Buffer.from(body).equals(payload)) throw new Error('Unexpected relay request');
  seen = true;
  return { status: 200, contentType: 'text/event-stream', body: expected };
} }, socketPath);
let bridge;
try {
  bridge = await startProviderBridge(socketPath, port);
  const response = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: {
      'content-type': 'application/json', 'content-length': String(payload.length),
      'x-goog-api-key': PROVIDER_BRIDGE_PLACEHOLDER, 'user-agent': 'mock-tirion',
    } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
  if (!seen || response.status !== 200 || !response.body.equals(expected)) throw new Error('Bridge probe failed');
  console.log('loopback-to-unix-bridge-passed');
} finally {
  await bridge?.close();
  await ipc.close();
}
