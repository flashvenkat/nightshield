import { expect, it } from 'vitest';
import { SandboxAnalysisReader } from '../src/sandbox-analysis-reader.js';
import { bracketSonarObservation } from '../src/sonar-analysis-provenance.js';

// Explicit opt-in: unauthenticated read-only public Sonar history; no model or repair.
// A later main analysis deliberately makes this historical-baseline test fail closed.
it.runIf(process.env.NIGHTSHIELD_LIVE_SONAR_HISTORY === '1')('brackets a read-only observation against the known post-merge main revision', async () => {
  const reader = new SandboxAnalysisReader();
  await expect(bracketSonarObservation(reader, {
    project: 'flashvenkat_nightshield-sandbox', branch: 'main',
    revision: 'b18404e90319f579c76bfff74a158b462218623b',
  }, async () => 'read-only observation')).resolves.toBe('read-only observation');
}, 30_000);
