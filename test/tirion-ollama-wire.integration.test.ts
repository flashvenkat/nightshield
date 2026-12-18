import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const fixture = fileURLToPath(new URL('./fixtures/mock-tirion-ollama-wire.mjs', import.meta.url));

describe.skipIf(process.env.TIRION_OLLAMA_WIRE_TEST !== '1')('isolated mock Ollama wire probe', () => {
  it('uses only the mock endpoint and receives its synthetic response', async () => {
    const binary = process.env.TIRION_TEST_BINARY;
    if (!binary || !isAbsolute(binary)) throw new Error('Set an absolute TIRION_TEST_BINARY');
    // The fixture independently refuses non-loopback interfaces. This is not a
    // substitute for separately verifying OS-enforced network isolation.
    const { stdout } = await run(process.execPath, [fixture], {
      env: {
        TIRION_OLLAMA_WIRE_TEST: '1', TIRION_TEST_BINARY: binary,
        ...(process.env.TIRION_TEST_TMPDIR ? { TIRION_TEST_TMPDIR: process.env.TIRION_TEST_TMPDIR } : {}),
        PATH: '/usr/bin:/bin',
      },
      timeout: 25_000, maxBuffer: 64 * 1024,
    });
    const result = JSON.parse(stdout) as {
      code: number | null; signal: string | null; timedOut: boolean; overflow: boolean; mockResponse: boolean;
      requests: { method: string; path: string; bodyKeys: string[] }[];
    };
    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.overflow).toBe(false);
    expect(result.mockResponse).toBe(true);
    expect(result.requests).toContainEqual(expect.objectContaining({ method: 'POST', path: '/api/chat', bodyKeys: expect.arrayContaining(['model', 'messages']) }));
    expect(result.requests.every(request =>
      (request.method === 'GET' && request.path === '/api/tags') ||
      (request.method === 'POST' && ['/api/show', '/api/chat'].includes(request.path)),
    )).toBe(true);
  }, 30_000);
});
