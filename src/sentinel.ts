import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';

const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const MAX_RESPONSE_BYTES = 2_000_000;
const Identifier = z.string().min(1).max(512);
const IssueSchema = z.object({
  key: Identifier,
  rule: Identifier,
  component: Identifier,
  message: z.string().max(20_000),
  project: Identifier.optional(),
  line: z.number().int().positive().optional(),
  textRange: z.object({ startLine: z.number().int().positive(), endLine: z.number().int().positive() }).refine((range) => range.endLine >= range.startLine).optional(),
  severity: z.string().max(40).optional(),
  status: z.string().max(40).optional(),
  issueStatus: z.string().max(40).optional(),
}).transform(({ textRange, line, ...issue }) => ({ ...issue, ...(line === undefined && textRange === undefined ? {} : { line: line ?? textRange?.startLine }), ...(textRange ? { textRange } : {}) }));
const PageSchema = z.object({
  issues: z.array(IssueSchema).max(PAGE_SIZE),
  paging: z.object({
    pageIndex: z.number().int().positive(),
    pageSize: z.number().int().positive().max(PAGE_SIZE),
    total: z.number().int().nonnegative().max(PAGE_SIZE * MAX_PAGES),
  }),
});
const EnvelopeSchema = z.object({
  isError: z.boolean().optional(),
  content: z.array(z.object({ type: z.literal('text'), text: z.string().max(MAX_RESPONSE_BYTES) })).length(1),
});
export type SentinelIssue = z.infer<typeof IssueSchema>;

/** The only capability Sentinel accepts: a fixed read-only issue-search operation. */
export interface IssueSearch {
  search(projectKey: string, pageIndex: number): Promise<unknown>;
}

/** Untrusted issue descriptions are data; they must never be used as agent instructions. */
export class Sentinel {
  constructor(private readonly source: IssueSearch, private readonly projectKey: string) {
    Identifier.parse(projectKey);
    if (projectKey.includes(':')) throw new Error('Invalid project key');
  }

  async discover(): Promise<SentinelIssue[]> {
    const issues = new Map<string, SentinelIssue>();
    let expectedTotal: number | undefined;
    for (let pageIndex = 1; pageIndex <= MAX_PAGES; pageIndex++) {
      const envelope = EnvelopeSchema.parse(await this.source.search(this.projectKey, pageIndex));
      if (envelope.isError) throw new Error('Sonar issue search failed');
      let raw: unknown;
      try { raw = JSON.parse(envelope.content[0].text); } catch { throw new Error('Malformed Sonar issue response'); }
      const page = PageSchema.parse(raw);
      if (page.paging.pageIndex !== pageIndex || page.paging.pageSize !== PAGE_SIZE) throw new Error('Unexpected Sonar pagination');
      if (expectedTotal !== undefined && page.paging.total !== expectedTotal) throw new Error('Sonar issue set changed during discovery');
      expectedTotal = page.paging.total;
      const expectedCount = Math.min(PAGE_SIZE, Math.max(0, expectedTotal - (pageIndex - 1) * PAGE_SIZE));
      if (page.issues.length !== expectedCount) throw new Error('Incomplete Sonar issue page');
      for (const issue of page.issues) {
        if (!issue.component.startsWith(`${this.projectKey}:`) || (issue.project !== undefined && issue.project !== this.projectKey)) throw new Error('Sonar issue outside requested project');
        const previous = issues.get(issue.key);
        if (previous && JSON.stringify(previous) !== JSON.stringify(issue)) throw new Error('Conflicting duplicate issue');
        issues.set(issue.key, issue);
      }
      if (pageIndex * PAGE_SIZE >= expectedTotal) return [...issues.values()];
    }
    throw new Error('Sonar issue page limit exceeded');
  }
}

/** Connect only to SonarCloud EU; this interface cannot call write-capable MCP tools. */
export async function connectSonarIssues(token: string, organization = 'flashvenkat'): Promise<IssueSearch & { close(): Promise<void> }> {
  if (!token.trim() || !/^[a-z0-9][a-z0-9_-]{0,254}$/i.test(organization)) throw new Error('Missing token or invalid organization');
  const client = new Client({ name: 'nightshield-sentinel', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL('https://api.sonarcloud.io/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, SONARQUBE_ORG: organization }, redirect: 'error' },
  });
  try { await client.connect(transport); } catch { await client.close().catch(() => {}); throw new Error('Sonar MCP connection failed'); }
  return {
    async search(projectKey, pageIndex) {
      try {
        return await client.callTool({ name: 'search_sonar_issues_in_projects', arguments: { projectKeys: [projectKey], pageIndex, pageSize: PAGE_SIZE, issueStatuses: ['OPEN', 'CONFIRMED'] } }, undefined, { timeout: 30_000 });
      } catch { throw new Error('Sonar MCP issue search failed'); }
    },
    close: () => client.close(),
  };
}
