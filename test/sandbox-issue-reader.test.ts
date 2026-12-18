import { afterEach, expect, it, vi } from 'vitest';
import { Sentinel } from '../src/sentinel.js';
import { SandboxIssueReader } from '../src/sandbox-issue-reader.js';

const project = 'flashvenkat_nightshield-sandbox';
const url = 'https://sonarcloud.io/api/issues/search?componentKeys=flashvenkat_nightshield-sandbox&branch=main&issueStatuses=OPEN%2CCONFIRMED&p=1&ps=100';
afterEach(() => vi.unstubAllGlobals());

it('feeds Sentinel a fixed public sandbox-main issue page without credentials', async () => {
  const issue = { key: 'issue-1', rule: 'typescript:S1', component: `${project}:src/a.ts`, message: 'untrusted', severity: 'MAJOR' };
  const fetcher = vi.fn(async () => {
    const response = new Response(JSON.stringify({ paging: { pageIndex: 1, pageSize: 100, total: 1 }, issues: [issue] }), { headers: { 'content-type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  });
  vi.stubGlobal('fetch', fetcher);
  expect(await new Sentinel(new SandboxIssueReader(), project).discover()).toEqual([issue]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [requested, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
  expect(requested).toBe(url);
  expect(options).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error' });
});

it('rejects rebinding, malformed responses and pre-aborted requests', async () => {
  const fetcher = vi.fn(async () => new Response('{broken', { headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', fetcher);
  const reader = new SandboxIssueReader();
  await expect(reader.search('other', 1)).rejects.toThrow('Sandbox issue read failed');
  await expect(reader.search(project, 0)).rejects.toThrow('Sandbox issue read failed');
  const controller = new AbortController(); controller.abort();
  await expect(new SandboxIssueReader(controller.signal).search(project, 1)).rejects.toThrow('Sandbox issue read failed');
  expect(fetcher).not.toHaveBeenCalled();
  await expect(reader.search(project, 1)).rejects.toThrow('Sandbox issue read failed');
});
