import { expect, it } from 'vitest';
import { inspectOvernightEvents } from '../src/overnight-recovery.js';
import type { ExecutionEvent } from '../src/execution-report.js';

const base = { version: 1 as const, operationId: 'op', timestamp: '2026-01-01T00:00:00.000Z' };

it('identifies unresolved claims without authorizing replay', () => {
  const events: ExecutionEvent[] = [
    { ...base, type: 'run_started' },
    { ...base, type: 'cycle_claimed', cycle: 2 },
    { ...base, type: 'cycle_claimed', cycle: 1 },
    { ...base, type: 'cycle_completed', cycle: 2 },
    { ...base, operationId: 'other', type: 'cycle_completed', cycle: 1 },
  ];
  const result = inspectOvernightEvents('op', events);
  expect(result.report.status).toBe('incomplete');
  expect(result.unresolvedCycles).toEqual([1]);
  expect(result.inconsistentCycleRecords).toBe(false);
  expect(result.replayAuthorized).toBe(false);
});

it('flags duplicate and unmatched cycle events without trusting completion status', () => {
  const result = inspectOvernightEvents('op', [
    { ...base, type: 'cycle_completed', cycle: 1 },
    { ...base, type: 'cycle_claimed', cycle: 1 },
    { ...base, type: 'cycle_claimed', cycle: 1 },
    { ...base, type: 'run_completed' },
  ]);
  expect(result.inconsistentCycleRecords).toBe(true);
  expect(result.unresolvedCycles).toEqual([1]);
  expect(result.replayAuthorized).toBe(false);
  expect(() => inspectOvernightEvents('op', [{ ...base, type: 'cycle_claimed', cycle: 0 }])).toThrow('Invalid execution event');
});
