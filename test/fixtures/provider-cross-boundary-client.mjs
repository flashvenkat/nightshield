import assert from 'node:assert/strict';
import { request } from 'node:http';
import { readdirSync } from 'node:fs';
import { PROVIDER_BRIDGE_PLACEHOLDER, startProviderBridge } from './provider-bridge.ts';

assert.notEqual(process.getuid(), 0, 'container must be non-root');
assert.deepEqual(readdirSync('/sys/class/net'), ['lo']);
const port = 18765;
const body = Buffer.from('{"contents":[{"parts":[{"text":"synthetic"}]}]}');
const expected = Buffer.from('data: {"synthetic":true}\n\ndata: [DONE]\n\n');
const bridge = await startProviderBridge('/relay.sock', port);
function send() {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST',
      path: '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
      headers: { 'content-type': 'application/json', 'content-length': String(body.length),
        accept: 'text/event-stream', 'x-goog-api-key': PROVIDER_BRIDGE_PLACEHOLDER, connection: 'close' } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, contentType: res.headers['content-type'], body: Buffer.concat(chunks) }));
    });
    req.setTimeout(5000, () => req.destroy(new Error('client request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}
try {
  const result = await send();
  assert.equal(result.status, 200);
  assert.equal(result.contentType, 'text/event-stream');
  assert.deepEqual(result.body, expected);
} finally {
  await bridge.close();
}
await assert.rejects(send(), { code: 'ECONNREFUSED' });
console.log('synthetic round trip and bridge cleanup passed');
