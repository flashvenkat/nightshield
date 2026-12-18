import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { renderEvidenceDashboard, renderEvidenceDashboardEvents } from '../src/evidence-dashboard.js';

it('renders a static, conservative snapshot of one operation', () => {
  const base = { version: 1 as const, operationId: 'op-1', timestamp: '2026-01-01T00:00:00.000Z' };
  const html = renderEvidenceDashboardEvents('op-1', [
    { ...base, type: 'run_started' },
    { ...base, type: 'cycle_claimed', cycle: 1 },
    { ...base, operationId: 'other', type: 'run_completed' },
  ]);
  expect(html).toContain('<td>incomplete</td>');
  expect(html).toContain('<th scope="row">Unresolved cycle claims</th><td>1</td>');
  expect(html).toContain('Replay is not authorized');
  expect(html).toContain("default-src 'none'");
  expect(html).not.toContain('<script');
  expect(html).not.toContain('other');
});

it('rejects invalid identifiers and damaged or missing log files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nightshield-dashboard-'));
  try {
    const path = join(dir, 'events');
    await expect(renderEvidenceDashboard('op', path)).rejects.toThrow();
    await writeFile(path, '{"bad":"<script>"}\n');
    await expect(renderEvidenceDashboard('op', path)).rejects.toThrow('Invalid execution log');
    await writeFile(path, '');
    await expect(renderEvidenceDashboard('<script>', path)).rejects.toThrow('Invalid operation identifier');
    expect(await renderEvidenceDashboard('op', path)).toContain('not recorded');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('renders provenance, duration, agent activity, sonar, provider usage, approvals, and timeline', () => {
  const html = renderEvidenceDashboardEvents('op-meta', [
    { version: 1, operationId: 'op-meta', timestamp: '2026-01-01T00:00:00.000Z', type: 'run_started' },
    { version: 1, operationId: 'op-meta', timestamp: '2026-01-01T00:05:30.000Z', type: 'issue_discovery_completed', issueCount: 3 },
    { version: 1, operationId: 'op-meta', timestamp: '2026-01-01T06:00:00.000Z', type: 'run_completed' },
  ], {
    dataProvenance: 'live',
    sonar: { projectKey: 'flashvenkat_nightshield-sandbox', branch: 'main', qualityGate: 'OK' },
    provider: { name: 'FreeLLMAPI', model: 'auto:nightshield', requestsAttempted: 4, requestsSucceeded: 3, rateLimitedCount: 1, budgetMax: 20 },
    pendingApprovals: ['cand-1'],
  });
  expect(html).toContain('LIVE');
  expect(html).toContain('6h 0m 0s');
  expect(html).toContain('Sentinel (Discovery)');
  expect(html).toContain('flashvenkat_nightshield-sandbox');
  expect(html).toContain('auto:nightshield');
  expect(html).toContain('cand-1');
  expect(html).toContain('issue_discovery_completed');
});
