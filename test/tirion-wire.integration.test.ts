import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const fixture = fileURLToPath(new URL('./fixtures/mock-tirion-wire.mjs', import.meta.url));

describe.skipIf(process.env.TIRION_WIRE_TEST !== '1')('local Tirion wire probe', () => {
  it('uses the local Gemini endpoint and receives a successful mock response', async () => {
    const binary = process.env.TIRION_TEST_BINARY;
    if (!binary?.startsWith('/')) throw new Error('Set an absolute TIRION_TEST_BINARY');
    const { stdout } = await run(process.execPath, [fixture], {
      env: { TIRION_WIRE_TEST: '1', TIRION_TEST_BINARY: binary, ...(process.env.TIRION_TEST_TMPDIR ? { TIRION_TEST_TMPDIR: process.env.TIRION_TEST_TMPDIR } : {}), ...(process.env.TIRION_WIRE_CONTAINER === '1' ? { TIRION_WIRE_CONTAINER: '1' } : {}), PATH: '/usr/bin:/bin' }, timeout: 35_000, maxBuffer: 64 * 1024,
    });
    const result = JSON.parse(stdout);
    console.log(JSON.stringify(result));
    expect(result.code).toBe(0);
    expect(result.request.method).toBe('POST');
    expect(result.request.path).toMatch(/^\/v1beta\/models\/gemini-3\.8-flash:(generateContent|streamGenerateContent)$/);
    expect(result.request.bodyKeys).toContain('contents');
    // Names only; neither request bodies nor credential/header values are recorded.
    console.log(JSON.stringify(result.request));
  }, 40_000);
});
