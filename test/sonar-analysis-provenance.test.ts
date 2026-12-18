import { describe, expect, it, vi } from 'vitest';
import { bracketSonarObservation, type AuthorizedAnalysisBaseline } from '../src/sonar-analysis-provenance.js';

const rev = 'a'.repeat(40);
const baseline: AuthorizedAnalysisBaseline = { project: 'synthetic-project', branch: 'synthetic-branch', revision: rev };
const analysis = { key: 'analysis-4', date: '2025-06-10T14:30:00+0000', revision: rev, extra: 'ignored' };
const older = [
  { key: 'analysis-3', date: '2025-06-09T14:30:00.123Z', revision: 'b'.repeat(40) },
  { key: 'analysis-2', date: '2025-06-08T14:30:00+00:00', revision: rev },
  { key: 'analysis-1', date: '2025-06-07T14:30:00Z', revision: rev },
];
const page = (analyses: unknown[] = [analysis, ...older], total = analyses.length, pageSize = 5, pageIndex = 1) => ({ paging: { pageIndex, pageSize, total }, analyses });
const run = (first: unknown, second: unknown = first) => {
  const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const observe = vi.fn().mockResolvedValue({ issues: ['synthetic'] });
  return { read, observe, result: bracketSonarObservation({ read }, baseline, observe) };
};

describe('Sonar analysis provenance bracket', () => {
  it('returns an observation only after two bound reads of the same latest analysis', async () => {
    const { read, observe, result } = run(page());
    expect(await result).toEqual({ issues: ['synthetic'] });
    expect(read.mock.calls).toEqual([[baseline.project, baseline.branch], [baseline.project, baseline.branch]]);
    expect(read.mock.invocationCallOrder[0]).toBeLessThan(observe.mock.invocationCallOrder[0]);
    expect(observe.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[1]);
    expect(observe).toHaveBeenCalledWith();
  });

  it('copies authorized parameters before the callback can mutate them', async () => {
    const mutable = { ...baseline };
    const read = vi.fn().mockResolvedValue(page());
    await bracketSonarObservation({ read }, mutable, async () => { mutable.project = 'other'; mutable.branch = 'other'; mutable.revision = 'c'.repeat(40); return 1; });
    expect(read.mock.calls).toEqual([[baseline.project, baseline.branch], [baseline.project, baseline.branch]]);
  });

  it.each([
    null, {}, page([]), page([analysis], 2), page([analysis], 6), page([analysis], 1, 5, 2),
    page([analysis], 1, 101), page([analysis], 0), page([analysis], 1.5),
    page([{ ...analysis, key: '' }]), page([{ ...analysis, key: ' '.repeat(3) }]),
    page([{ ...analysis, key: 'x'.repeat(513) }]), page([analysis, analysis]),
    page([{ ...analysis, revision: undefined }]), page([{ ...analysis, revision: 'A'.repeat(40) }]),
    page([{ ...analysis, revision: 'a'.repeat(39) }]), page([{ ...analysis, date: 'not-a-date' }]),
    page([{ ...analysis, date: '2025-02-30T12:00:00Z' }]),
    page([{ ...analysis, date: '2025-06-10T14:30:00' }]),
    page([{ ...analysis, date: '2025-06-10T14:30:00+1460' }]),
    page([older[0], analysis]),
    page([analysis, { ...older[0], date: '2025-06-10T15:30:00+0100' }]),
    { ...page(), extra: 'x'.repeat(256_001) },
  ])('rejects malformed, incomplete, ambiguous or unbounded responses', async (response) => {
    const { observe, result } = run(response);
    await expect(result).rejects.toThrow('Sonar analysis provenance check failed');
    expect(observe).not.toHaveBeenCalled();
  });

  it('rejects baseline mismatch and invalid authorized inputs before observing', async () => {
    const { observe, result } = run(page([{ ...analysis, revision: 'b'.repeat(40) }]));
    await expect(result).rejects.toThrow('Sonar analysis provenance check failed');
    expect(observe).not.toHaveBeenCalled();
    const read = vi.fn();
    await expect(bracketSonarObservation({ read }, { ...baseline, branch: '' }, observe)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    page([{ ...analysis, key: 'new' }]),
    page([{ ...analysis, revision: 'b'.repeat(40) }]),
    page([{ ...analysis, date: '2025-06-10T14:30:00Z' }]),
    page([]),
  ])('withholds observation if the second read changes or fails validation', async (after) => {
    const { observe, result } = run(page(), after);
    await expect(result).rejects.toThrow('Sonar analysis provenance check failed');
    expect(observe).toHaveBeenCalledOnce();
  });

  it('withholds the result when a newer analysis appears during observation', async () => {
    const newer = { ...analysis, key: 'new', date: '2025-06-11T00:00:00Z' };
    const { result } = run(page(), page([newer, analysis, ...older]));
    await expect(result).rejects.toThrow('Sonar analysis provenance check failed');
  });

  it('sanitizes source and callback failures', async () => {
    const observe = vi.fn().mockRejectedValue(new Error('secret observation'));
    const read = vi.fn().mockRejectedValue(new Error('secret source'));
    await expect(bracketSonarObservation({ read }, baseline, observe)).rejects.toThrow(/^Sonar analysis provenance check failed$/);
    expect(observe).not.toHaveBeenCalled();
    read.mockResolvedValue(page());
    await expect(bracketSonarObservation({ read }, baseline, observe)).rejects.toThrow(/^Sonar analysis provenance check failed$/);
    expect(read).toHaveBeenCalledTimes(2);
    const readAfter = vi.fn().mockResolvedValueOnce(page()).mockRejectedValueOnce(new Error('secret after'));
    await expect(bracketSonarObservation({ read: readAfter }, baseline, async () => 'secret result')).rejects.toThrow(/^Sonar analysis provenance check failed$/);
  });
});
