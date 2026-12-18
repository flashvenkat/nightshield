import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReadStream } from 'node:tty';
import { afterEach, expect, it, vi } from 'vitest';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { prepareEngineerInput } from '../src/engineer-container.js';
import { EngineerDockerWorker, TrustedEngineerImage, TrustedEngineerIpc, type EngineerDockerTransport } from '../src/engineer-docker.js';
import { PROVIDER_BRIDGE_PLACEHOLDER } from '../src/provider-bridge.js';
import { provisionHostRelay } from '../src/provider-gateway.js';
import { startProviderIpc } from '../src/provider-ipc.js';
import { Snapshot } from '../src/snapshot.js';
import { handoffWorkerCandidate } from '../src/worker-candidate.js';
import { runReportedWorkflow } from '../src/reported-workflow.js';

// This composes real host components but simulates the container and provider; it is not a security proof.
const key = 'synthetic-host-api-credential';
const hostSecret = 'synthetic-host-environment-credential';
const endpoint = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
const payload = Buffer.from('{"contents":[{"parts":[{"text":"repair"}]}]}');
const sse = 'data: {"candidates":[{"finishReason":"STOP"}]}\n\ndata: [DONE]\n\n';
const id = 'b'.repeat(64);
class Terminal extends EventEmitter {
  isTTY = true; isRaw = false; destroyed = false;
  readableFlowing: boolean | null = false; readableLength = 0;
  setRawMode(mode: boolean) { this.isRaw = mode; return this; }
  pause() { this.readableFlowing = false; return this; }
  resume() { this.readableFlowing = true; return this; }
}
let root: string | undefined;
let ipc: Awaited<ReturnType<typeof startProviderIpc>> | undefined;
afterEach(async () => {
  await ipc?.close(); ipc = undefined;
  vi.unstubAllGlobals(); vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});
async function restart(max: number) {
  await ipc?.close(); ipc = undefined;
  const tty = new Terminal();
  const pending = provisionHostRelay(tty as unknown as ReadStream, root!, max);
  expect(tty.isRaw).toBe(true);
  tty.emit('data', Buffer.from(key + '\r'));
  const relay = await pending;
  expect(tty.isRaw).toBe(false);
  ipc = await startProviderIpc(relay, join(root!, 'ipc', 'nightshield-provider.sock'));
}
function send() {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ socketPath: join(root!, 'ipc', 'nightshield-provider.sock'), path: endpoint, method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json', accept: 'text/event-stream', 'content-length': String(payload.length), connection: 'close' } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject); req.end(payload);
  });
}
function setup() {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'engineer-e2e-'));
  mkdirSync(join(root, 'ipc'), { mode: 0o700 });
  mkdirSync(join(root, 'fence'), { mode: 0o700 });
  mkdirSync(join(root, 'checkpoints'), { mode: 0o700 });
}

it('composes Omega, prepared input, mock Docker, real IPC and relay, and candidate handoff offline', async () => {
  setup();
  vi.stubEnv('SYNTHETIC_HOST_SECRET', hostSecret);
  const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(sse, { headers: { 'content-type': 'text/event-stream', 'x-private': key } }));
  vi.stubGlobal('fetch', fetchMock);
  await restart(1);
  const base = Snapshot.fromUntrustedFiles([{ path: 'src/main.ts', executable: false, content: Buffer.from('old') }, { path: 'README.md', executable: false, content: Buffer.from('unchanged') }]);
  const prompt = Buffer.from(`Repair src/main.ts. Provider placeholder: ${PROVIDER_BRIDGE_PLACEHOLDER}`);
  const prepared = prepareEngineerInput({ snapshot: base, expectedSnapshotDigest: base.digest, prompt, expectedPromptSha256: createHash('sha256').update(prompt).digest('hex'), authorizedPath: 'src/main.ts' });
  const candidate = Buffer.from('repaired');
  let handed: Snapshot | undefined;
  const invoke = vi.fn<EngineerDockerTransport['invoke']>(async (args, options) => {
    const exposed = Buffer.concat([Buffer.from(JSON.stringify(args)), options.input ?? Buffer.alloc(0)]);
    expect(exposed.includes(Buffer.from(key))).toBe(false);
    expect(exposed.includes(Buffer.from(hostSecret))).toBe(false);
    if (args[0] === 'image') return { exitCode: 0, stdout: Buffer.from('{"env":null,"volumes":null}\n') };
    if (args[0] === 'create' || args[0] === 'rm') return { exitCode: 0, stdout: Buffer.from(id) };
    expect(args[0]).toBe('start');
    expect(options.input!.subarray(0, 8).toString()).toBe('NSEIN001');
    expect(options.input!.includes(Buffer.from(PROVIDER_BRIDGE_PLACEHOLDER))).toBe(true);
    const response = await send(); // Simulated worker sends the actual IPC protocol, without a credential header.
    expect(response).toEqual({ status: 200, body: sse });
    const header = Buffer.alloc(12); header.write('NSEOUT01'); header.writeUInt32BE(candidate.length, 8);
    return { exitCode: 0, stdout: Buffer.concat([header, candidate]) };
  });
  const worker = new EngineerDockerWorker({ image: TrustedEngineerImage.fromTrustedLocalDigest(`sha256:${'a'.repeat(64)}`), ipc: TrustedEngineerIpc.fromTrustedWorkerSocket(join(root!, 'ipc', 'nightshield-provider.sock')), fenceDirectory: join(root!, 'fence'), transport: { invoke } });
  const checkpoints = new LocalCheckpointStore(join(root!, 'checkpoints'));
  const commit = 'a'.repeat(40);
  const result = await runReportedWorkflow({ logPath: join(root!, 'events.jsonl'), reportId: 'mock-e2e', projectKey: 'fixture', baseCommit: commit, operationKey: 'mock-e2e', checkpoints, currentCommit: async () => commit, discover: async () => [{ key: 'issue-1', rule: 'rule', component: 'fixture:src/main.ts', project: 'fixture', message: 'untrusted' }], worker: async task => {
    expect(task.path).toBe('src/main.ts');
    const output = await worker.run(prepared, 20_000);
    expect(output.untrustedOutput).toEqual(candidate);
    handed = handoffWorkerCandidate(base, base.digest, task.path, output.untrustedOutput);
  }, verify: async () => { expect(handed?.files().find(f => f.path === 'src/main.ts')?.content).toEqual(new Uint8Array(candidate)); } });
  expect(result.workflow.status, JSON.stringify(result.workflow)).toBe('succeeded');
  expect(result.report).toMatchObject({ status: 'completed', discoveredTasks: 1, tasks: { started: 1, verified: 1, failed: 0 } });
  const log = readFileSync(join(root!, 'events.jsonl'), 'utf8');
  expect(log).not.toContain(key);
  expect(log).not.toContain(hostSecret);
  expect(log).not.toContain('untrusted issue text');
  expect(handed!.digest).not.toBe(base.digest);
  expect(Buffer.from(handed!.files().find(f => f.path === 'README.md')!.content).toString()).toBe('unchanged');
  expect((await checkpoints.list()).length).toBeGreaterThan(0);
  expect(invoke.mock.calls.map(([args]) => args[0])).toEqual(['image', 'create', 'start', 'rm']);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect((fetchMock.mock.calls[0][1]!.headers as Record<string, string>)['x-goog-api-key']).toBe(key);
  expect(readFileSync(join(root!, 'nightshield-request-budget', 'state'), 'utf8')).toBe('{"max":1,"count":1}');
  await restart(1);
  expect(await send()).toEqual({ status: 502, body: 'Request rejected\n' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('reports an ambiguous worker failure as reconciliation required', async () => {
  setup();
  const commit = 'a'.repeat(40);
  const verify = vi.fn();
  const result = await runReportedWorkflow({
    logPath: join(root!, 'events.jsonl'), reportId: 'failed-run', projectKey: 'fixture', baseCommit: commit,
    operationKey: 'failed-run', checkpoints: new LocalCheckpointStore(join(root!, 'checkpoints')),
    currentCommit: async () => commit,
    discover: async () => [{ key: 'issue-1', rule: 'rule', component: 'fixture:src/main.ts', project: 'fixture', message: 'untrusted' }],
    worker: async () => { throw new Error('synthetic private diagnostic'); }, verify,
  });
  expect(result.workflow.status).not.toBe('succeeded');
  expect(result.report).toMatchObject({ status: 'reconciliation_required', tasks: { started: 1, verified: 0, failed: 1 } });
  expect(verify).not.toHaveBeenCalled();
  expect(readFileSync(join(root!, 'events.jsonl'), 'utf8')).not.toContain('synthetic private diagnostic');
});

it('reports an existing handoff fence as requiring reconciliation without entering the worker', async () => {
  setup();
  const checkpoints = new LocalCheckpointStore(join(root!, 'checkpoints'));
  await checkpoints.claimHandoff('existing');
  const worker = vi.fn();
  const result = await runReportedWorkflow({
    logPath: join(root!, 'events.jsonl'), reportId: 'retry', projectKey: 'fixture', baseCommit: 'a'.repeat(40),
    operationKey: 'existing', checkpoints, currentCommit: async () => 'a'.repeat(40),
    discover: async () => [{ key: 'one', rule: 'rule', component: 'fixture:src/main.ts', message: '' }],
    worker, verify: async () => {},
  });
  expect(result.workflow.status).not.toBe('succeeded');
  expect(result.report.status).toBe('reconciliation_required');
  expect(worker).not.toHaveBeenCalled();
  await expect(checkpoints.claimHandoff('existing')).rejects.toThrow('reconciliation required');
});

it('persists a quota stop across relay reprovisioning without returning provider secrets', async () => {
  setup();
  const fetchMock = vi.fn(async () => new Response(`quota ${key}`, { status: 429, headers: { 'x-private': key } }));
  vi.stubGlobal('fetch', fetchMock);
  await restart(3);
  expect(await send()).toEqual({ status: 502, body: 'Request rejected\n' });
  expect(existsSync(join(root!, 'nightshield-provider.fence'))).toBe(true);
  await restart(3);
  expect(await send()).toEqual({ status: 502, body: 'Request rejected\n' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(readFileSync(join(root!, 'nightshield-request-budget', 'state'), 'utf8')).toBe('{"max":3,"count":1}');
});
