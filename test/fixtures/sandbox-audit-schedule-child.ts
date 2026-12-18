import { join } from 'node:path';
import { runSandboxAuditSchedule } from '../../src/sandbox-audit-schedule.js';

const directory = process.argv[2];
const url = 'https://sonarcloud.io/api/project_analyses/search?project=flashvenkat_nightshield-sandbox&branch=main&ps=100';
if (process.env.NIGHTSHIELD_LIVE_AUDIT !== '1') globalThis.fetch = async request => {
  const requested = String(request);
  const payload = requested.includes('/api/issues/search?')
    ? { paging: { pageIndex: 1, pageSize: 100, total: 0 }, issues: [] }
    : { paging: { pageIndex: 1, pageSize: 100, total: 1 }, analyses: [{ key: 'synthetic', date: '2026-12-17T18:20:00+0000', revision: 'b18404e90319f579c76bfff74a158b462218623b' }] };
  const response = new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
  Object.defineProperty(response, 'url', { value: requested.includes('/api/issues/search?') ? requested : url });
  return response;
};
runSandboxAuditSchedule({ directory, runId: 'crash-audit', durationMs: 10_000, intervalMs: 2_000, maxCycles: 2 })
  .then(result => process.stdout.write(`${JSON.stringify(result)}\n`))
  .catch(() => { process.stderr.write('Audit failed\n'); process.exitCode = 1; });
