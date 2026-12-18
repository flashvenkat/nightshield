import { describe, expect, it, vi } from 'vitest';
import { SandboxAnalysisReader } from '../src/sandbox-analysis-reader.js';
import { bracketSonarObservation } from '../src/sonar-analysis-provenance.js';

const project = 'flashvenkat_nightshield-sandbox';
const url = `https://sonarcloud.io/api/project_analyses/search?project=${project}&branch=main&ps=100`;
const rev = 'a'.repeat(40);
const page = { paging: { pageIndex: 1, pageSize: 100, total: 1 }, analyses: [{ key: 'one', date: '2025-01-01T00:00:00Z', revision: rev }] };
const bytes = (s: string) => new TextEncoder().encode(s);
function response(chunks: Uint8Array[] = [bytes(JSON.stringify(page))], init: ResponseInit = {}, responseUrl = url): Response {
  const stream = new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } });
  const result = new Response(stream, { ...init, headers: init.headers ?? { 'content-type': 'application/json' } });
  Object.defineProperty(result, 'url', { value: responseUrl });
  return result;
}
function seam(fn: () => Promise<Response>): typeof fetch { return fn as typeof fetch; }

describe('sandbox analysis reader', () => {
  it('does no I/O at construction, pins the request, and integrates with the bracket', async () => {
    const fetcher = vi.fn(async () => response());
    const reader = new SandboxAnalysisReader({ fetch: fetcher as typeof fetch });
    expect(fetcher).not.toHaveBeenCalled();
    const observe = vi.fn(async () => 'observation');
    await expect(bracketSonarObservation(reader, { project, branch: 'main', revision: rev }, observe)).resolves.toBe('observation');
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const call of fetcher.mock.calls as unknown as [string, RequestInit][]) {
      expect(call[0]).toBe(url);
      expect(call[1]).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store' });
      expect(call[1].headers).toBeUndefined();
      expect(call[1].signal).toBeInstanceOf(AbortSignal);
    }
    expect(observe).toHaveBeenCalledOnce();
  });

  it('rejects rebinding and invalid configuration without fetching', async () => {
    const fetcher = vi.fn(async () => response());
    const reader = new SandboxAnalysisReader({ fetch: fetcher as typeof fetch });
    for (const [p, b] of [['other', 'main'], [project, 'master'], [project, 'main ']]) {
      await expect(reader.read(p, b)).rejects.toThrow('Sandbox analysis read failed');
    }
    expect(fetcher).not.toHaveBeenCalled();
    for (const timeoutMs of [0, -1, NaN, Infinity, 10001, 1.5]) expect(() => new SandboxAnalysisReader({ timeoutMs })).toThrow();
  });

  it('sanitizes transport and protocol failures including redirects', async () => {
    const redirected = response();
    Object.defineProperty(redirected, 'redirected', { value: true });
    const cases: (() => Promise<Response>)[] = [
      async () => { throw new Error('secret transport details'); },
      async () => response([], { status: 401 }),
      async () => response([], { headers: { 'content-type': 'text/html' } }),
      async () => response([], { headers: {} }),
      async () => response([], {}, url + '&other=1'),
      async () => redirected,
      async () => response([bytes('{bad')]),
      async () => response([], { headers: { 'content-type': 'application/json', 'content-length': '256001' } }),
      async () => response([], { headers: { 'content-type': 'application/json', 'content-length': 'invalid' } }),
      async () => { const r = new Response(null, { headers: { 'content-type': 'application/json' } }); Object.defineProperty(r, 'url', { value: url }); return r; },
    ];
    for (const f of cases) await expect(new SandboxAnalysisReader({ fetch: seam(f) }).read(project, 'main')).rejects.toThrow(/^Sandbox analysis read failed$/);
  });

  it('enforces streamed bytes despite a deceitful content-length', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array(100_000)); }, cancel });
    const r = new Response(stream, { headers: { 'content-type': 'application/json', 'content-length': '1' } });
    Object.defineProperty(r, 'url', { value: url });
    await expect(new SandboxAnalysisReader({ fetch: seam(async () => r) }).read(project, 'main')).rejects.toThrow('Sandbox analysis read failed');
    expect(cancel).toHaveBeenCalled();
  });

  it('decodes split UTF-8 and rejects malformed UTF-8', async () => {
    const data = bytes(JSON.stringify({ value: '🌙' }));
    const pos = data.indexOf(0xf0);
    const reader = new SandboxAnalysisReader({ fetch: seam(async () => response([data.slice(0, pos + 2), data.slice(pos + 2)])) });
    await expect(reader.read(project, 'main')).resolves.toEqual({ value: '🌙' });
    const invalid = new SandboxAnalysisReader({ fetch: seam(async () => response([bytes('{"x":"'), new Uint8Array([0xc3, 0x28]), bytes('"}')])) });
    await expect(invalid.read(project, 'main')).rejects.toThrow('Sandbox analysis read failed');
  });

  it('times out stalled fetch and aborts its signal', async () => {
    let signal: AbortSignal | undefined;
    const fetcher = ((_url: string | URL | Request, init?: RequestInit) => { signal = init?.signal ?? undefined; return new Promise<Response>(() => {}); }) as typeof fetch;
    await expect(new SandboxAnalysisReader({ fetch: fetcher, timeoutMs: 10 }).read(project, 'main')).rejects.toThrow('Sandbox analysis read failed');
    expect(signal?.aborted).toBe(true);
  });

  it('propagates external cancellation and does not start a pre-aborted read', async () => {
    let transportSignal: AbortSignal | undefined;
    const fetcher = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      transportSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    });
    const reader = new SandboxAnalysisReader({ fetch: fetcher as typeof fetch });
    const before = new AbortController(); before.abort();
    await expect(reader.read(project, 'main', before.signal)).rejects.toThrow('Sandbox analysis read failed');
    expect(fetcher).not.toHaveBeenCalled();
    const during = new AbortController();
    const pending = reader.read(project, 'main', during.signal);
    during.abort();
    await expect(pending).rejects.toThrow('Sandbox analysis read failed');
    expect(transportSignal?.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('cancels a stalled response body on an external stop request', async () => {
    let pulling!: () => void;
    const ready = new Promise<void>(resolveReady => { pulling = resolveReady; });
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ pull: () => { pulling(); return new Promise<void>(() => {}); }, cancel });
    const r = new Response(stream, { headers: { 'content-type': 'application/json' } });
    Object.defineProperty(r, 'url', { value: url });
    const controller = new AbortController();
    const pending = new SandboxAnalysisReader({ fetch: seam(async () => r) }).read(project, 'main', controller.signal);
    await ready;
    controller.abort();
    await expect(pending).rejects.toThrow('Sandbox analysis read failed');
    expect(cancel).toHaveBeenCalled();
  });

  it('times out a stalled body even when cancel hangs', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const stream = new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}), cancel });
    const r = new Response(stream, { headers: { 'content-type': 'application/json' } });
    Object.defineProperty(r, 'url', { value: url });
    await expect(new SandboxAnalysisReader({ fetch: seam(async () => r), timeoutMs: 10 }).read(project, 'main')).rejects.toThrow('Sandbox analysis read failed');
    expect(cancel).toHaveBeenCalled();
  });

  it('fails the bracket if the synthetic latest record changes', async () => {
    let calls = 0;
    const reader = new SandboxAnalysisReader({ fetch: seam(async () => response([bytes(JSON.stringify({ ...page, analyses: [{ ...page.analyses[0], key: ++calls === 1 ? 'one' : 'two' }] }))])) });
    await expect(bracketSonarObservation(reader, { project, branch: 'main', revision: rev }, async () => 'x')).rejects.toThrow('Sonar analysis provenance check failed');
  });
});
