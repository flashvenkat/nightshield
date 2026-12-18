import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { startProviderIpc } from '../src/provider-ipc.js';
import { runCrossBoundaryContainer } from './support/provider-cross-boundary-docker.js';
const endpoint = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
const requestBody = Buffer.from('{"contents":[{"parts":[{"text":"synthetic"}]}]}');
const responseBody = Buffer.from('data: {"synthetic":true}\n\ndata: [DONE]\n\n');

// Opt in with NIGHTSHIELD_DOCKER_IPC_TEST=1; optionally select a locally present,
// trusted local Node >=22.18 image ID with NIGHTSHIELD_DOCKER_IPC_IMAGE.
// The Docker daemon, host, image and private directory/ancestors are trusted. A
// read-only socket bind limits filesystem writes, not IPC access: the container
// can send arbitrary IPC requests. This is not a sandbox or billing proof, and
// UID mapping, rootless daemons and Docker Desktop socket binds may not work.
const enabled = process.env.NIGHTSHIELD_DOCKER_IPC_TEST === '1';
it.skipIf(!enabled)('round-trips synthetic SSE across a network-none Docker boundary', async () => {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (!uid || gid === undefined) throw new Error('Integration test requires a non-root Unix host user');
  const image = process.env.NIGHTSHIELD_DOCKER_IPC_IMAGE;
  if (!image || !/^sha256:[0-9a-f]{64}$/.test(image)) throw new Error('A trusted local image ID is required');
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'nightshield-ipc-'));
  const socket = join(dir, 'relay.sock');
  const name = `nightshield-ipc-test-${randomUUID()}`;
  const docker = (args: readonly string[], input?: Uint8Array) => new Promise<string>((resolve, reject) => {
    const child = execFile('/usr/bin/docker', [...args], { timeout: 20_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error); else resolve(stdout);
    });
    child.stdin?.on('error', () => {}); // The child may exit before consuming input.
    child.stdin?.end(input);
  });
  const relay = { relay: vi.fn(async () => ({ status: 200 as const, contentType: 'text/event-stream' as const, body: responseBody })) };
  let ipc: Awaited<ReturnType<typeof startProviderIpc>> | undefined;
  try {
    ipc = await startProviderIpc(relay, socket);
    expect(lstatSync(socket).mode & 0o777).toBe(0o600);
    const stdout = await runCrossBoundaryContainer({
      invoke: docker, name, image, socket, uid, gid,
      bridge: readFileSync(resolve('src/provider-bridge.ts')),
      client: readFileSync(resolve('test/fixtures/provider-cross-boundary-client.mjs')),
    });
    expect(stdout.trim()).toBe('synthetic round trip and bridge cleanup passed');
    expect(relay.relay).toHaveBeenCalledTimes(1);
    expect(relay.relay).toHaveBeenCalledWith('POST', endpoint, requestBody);
  } finally {
    try {
      await ipc?.close();
      expect(existsSync(socket)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, 90_000);
