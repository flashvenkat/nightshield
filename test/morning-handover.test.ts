import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { appendExecutionEvent } from '../src/execution-report.js';
import { renderMorningHandover } from '../src/morning-handover.js';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

it('renders only recorded observations and distinguishes claims from completion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nightshield-handover-'));
  directories.push(dir);
  const path = join(dir, 'events');
  const base = { version: 1 as const, operationId: 'op-1', timestamp: '2026-01-01T00:00:00.000Z' };
  await appendExecutionEvent(path, { ...base, type: 'run_started' });
  await appendExecutionEvent(path, { ...base, type: 'cycle_claimed', cycle: 1 });
  await appendExecutionEvent(path, { ...base, type: 'candidate_stored', candidateId: 'candidate-1', digest: 'a'.repeat(64) });
  await appendExecutionEvent(path, { ...base, operationId: 'other', type: 'run_completed' });
  const output = await renderMorningHandover('op-1', path);
  expect(output).toContain('Recorded status: incomplete');
  expect(output).toContain('Recorded events: 3');
  expect(output).toContain('Cycles claimed: 1\n- Cycles completed: 0');
  expect(output).toContain(`Candidate SHA-256: ${'a'.repeat(64)}`);
  expect(output).toContain('not independently verified repairs or Sonar analysis');
  expect(output).toContain('manual reconciliation');
});

it('rejects missing or damaged logs and does not render arbitrary event text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nightshield-handover-'));
  directories.push(dir);
  const path = join(dir, 'events');
  await expect(renderMorningHandover('op-1', path)).rejects.toThrow();
  await writeFile(path, '{"untrusted":"secret"}\n');
  await expect(renderMorningHandover('op-1', path)).rejects.toThrow('Invalid execution log');
  await writeFile(path, '');
  const output = await renderMorningHandover('op-1', path);
  expect(output).toContain('Recorded status: incomplete');
  expect(output).toContain('Candidate: not recorded');
  await expect(renderMorningHandover('bad\n# injected', path)).rejects.toThrow('Invalid operation identifier');
});
