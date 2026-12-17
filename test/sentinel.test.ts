import { describe, expect, it, vi } from 'vitest';
import { Sentinel, type IssueSearch } from '../src/sentinel.js';

const project = 'flashvenkat_nightshield-sandbox';
const issue = { key: 'issue-1', rule: 'typescript:S3923', component: `${project}:src/status.ts`, project, message: 'Replace the duplicated branches.', line: 3 };
const page = (issues: unknown[], total = issues.length, index = 1) => ({ isError: false, content: [{ type: 'text', text: JSON.stringify({ issues, paging: { pageIndex: index, pageSize: 100, total } }) }] });
const source = (response: unknown): IssueSearch => ({ search: vi.fn().mockResolvedValue(response) });

describe('Sentinel issue discovery', () => {
  it('discovers and validates actual-shaped Sonar MCP issues', async () => {
    const search = vi.fn().mockResolvedValue(page([issue]));
    expect(await new Sentinel({ search }, project).discover()).toEqual([issue]);
    expect(search).toHaveBeenCalledWith(project, 1);
  });
  it('normalizes real MCP textRange locations and status', async () => {
    const { line: _line, ...withoutLine } = issue;
    const actual = { ...withoutLine, status: 'OPEN', textRange: { startLine: 3, endLine: 7 } };
    expect(await new Sentinel(source(page([actual])), project).discover()).toEqual([{ ...actual, line: 3 }]);
  });
  it('returns an empty list for an empty result', async () => {
    expect(await new Sentinel(source(page([])), project).discover()).toEqual([]);
  });
  it('deduplicates stable issue IDs across returned records', async () => {
    expect(await new Sentinel(source(page([issue, issue])), project).discover()).toEqual([issue]);
  });
  it('rejects conflicting duplicates', async () => {
    await expect(new Sentinel(source(page([issue, { ...issue, message: 'different' }])), project).discover()).rejects.toThrow('Conflicting');
  });
  it.each([
    { content: [{ type: 'text', text: '{' }] },
    page([{ ...issue, key: '' }]),
    { isError: true, content: [{ type: 'text', text: '{}' }] },
    page([], 1),
    page([{ ...issue, component: 'another-project:src/file.ts' }]),
    page([issue], 1, 2),
  ])('rejects malformed, failed or inconsistent responses', async (response) => {
    await expect(new Sentinel(source(response), project).discover()).rejects.toThrow();
  });
  it('retrieves multiple pages without losing issues', async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({ ...issue, key: `issue-${i}` }));
    const search = vi.fn().mockResolvedValueOnce(page(first, 101, 1)).mockResolvedValueOnce(page([{ ...issue, key: 'last' }], 101, 2));
    expect(await new Sentinel({ search }, project).discover()).toHaveLength(101);
    expect(search).toHaveBeenCalledTimes(2);
  });
  it('fails when totals change between pages', async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({ ...issue, key: `issue-${i}` }));
    const search = vi.fn().mockResolvedValueOnce(page(first, 101, 1)).mockResolvedValueOnce(page([], 100, 2));
    await expect(new Sentinel({ search }, project).discover()).rejects.toThrow('changed');
  });
});
