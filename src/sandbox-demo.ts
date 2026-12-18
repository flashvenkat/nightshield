import { createHash } from 'node:crypto';
import { Sentinel, type IssueSearch } from './sentinel.js';
import { Snapshot } from './snapshot.js';
import { proposeDeterministicRepair } from './deterministic-repair.js';
import { validateSnapshotAgainstCommit, type IsolatedTestRunner } from './verification.js';
import { runPatchWorkflow } from './patch-workflow.js';
import { CandidateStore } from './candidate-store.js';
import type { LocalCheckpointStore } from './checkpoints.js';
import { bracketSonarObservation, type LatestAnalysisReader } from './sonar-analysis-provenance.js';

const PROJECT = 'flashvenkat_nightshield-sandbox';
export type SandboxDemoPlan = Readonly<{ projectKey: string; baseCommit: string; baseDigest: string; issueKey: string; path: string; rule: string; line: number; sourceSha256: string }>;

/**
 * Read-only Sentinel discovery followed by an explicit trusted operator approval
 * callback, then the deterministic (not AI) patch workflow. The caller must verify
 * independently that the Sonar issue set is current for analysisCommit; neither an
 * IssueSearch nor a supplied commit string proves that provenance. The callback is
 * an application trust boundary, not an OS-enforced authorization. A real operator
 * must inspect and approve this exact plan; do not use automatic approval in production.
 * Repository, store, checkpoint and log directories must be exclusively controlled.
 * This function does not apply, push or merge a candidate.
 */
type SandboxDemoOptions = {
  source: IssueSearch; repository: string; baseCommit: string; analysisCommit: string;
  base: Snapshot; baseDigest: string; issueKey: string; authorizedPath: string;
  operationKey: string; checkpoints: LocalCheckpointStore; candidateStore: CandidateStore;
  logPath: string; reportId: string; runner: IsolatedTestRunner;
  approve: (plan: SandboxDemoPlan) => Promise<boolean>;
};

export async function runApprovedSandboxDemo(options: SandboxDemoOptions) {
  return runSandboxDemo(options);
}

/**
 * Optional stronger discovery path. The reader and issue source are trusted
 * adapters: the caller must independently bind them to the same Sonar project,
 * main branch and endpoint, limit their responses and ensure discovery is
 * read-only. Bracketing cannot detect rollback/ABA, bind later actions, or
 * authorize repair. Approval and independent verification remain mandatory.
 */
export async function runBracketedSandboxDemo(options: Omit<SandboxDemoOptions, 'analysisCommit'> & { analysisReader: LatestAnalysisReader }) {
  const { analysisReader, ...rest } = options;
  if (!analysisReader || typeof analysisReader.read !== 'function') throw new Error('Trusted analysis reader required');
  return runSandboxDemo({ ...rest, analysisCommit: rest.baseCommit }, analysisReader);
}

async function runSandboxDemo(options: SandboxDemoOptions, analysisReader?: LatestAnalysisReader) {
  if (options.analysisCommit !== options.baseCommit || !/^[a-f0-9]{40}$/.test(options.baseCommit)) throw new Error('Authorized matching Sonar analysis revision required');
  if (!(options.candidateStore instanceof CandidateStore) || typeof options.approve !== 'function') throw new Error('Candidate store and explicit approval required');
  const base = new Snapshot(options.base.files(), options.baseDigest);
  validateSnapshotAgainstCommit(options.repository, '', base, options.baseCommit);
  const file = base.files().find(entry => entry.path === options.authorizedPath);
  if (!file || file.executable) throw new Error('Authorized source missing');
  const source = Buffer.from(file.content).toString('utf8');
  if (!Buffer.from(source, 'utf8').equals(Buffer.from(file.content))) throw new Error('Invalid source encoding');
  const sourceSha256 = createHash('sha256').update(file.content).digest('hex');
  const discover = () => new Sentinel(options.source, PROJECT).discover();
  const issues = analysisReader
    ? await bracketSonarObservation(analysisReader, { project: PROJECT, branch: 'main', revision: options.baseCommit }, discover)
    : await discover();
  const selected = issues.filter(issue => issue.key === options.issueKey && issue.component === `${PROJECT}:${options.authorizedPath}` && issue.rule === 'typescript:S3923');
  if (selected.length !== 1 || !selected[0].line) throw new Error('Supported authorized finding with line required');
  const issue = selected[0];
  const plan: SandboxDemoPlan = Object.freeze({ projectKey: PROJECT, baseCommit: options.baseCommit, baseDigest: options.baseDigest,
    issueKey: issue.key, path: options.authorizedPath, rule: issue.rule, line: issue.line!, sourceSha256 });
  if (await options.approve(plan) !== true) throw new Error('Sandbox repair approval required');
  const result = await runPatchWorkflow({ repository: options.repository, projectKey: PROJECT, baseCommit: options.baseCommit,
    base, baseDigest: options.baseDigest, authorizedPath: options.authorizedPath, operationKey: options.operationKey,
    checkpoints: options.checkpoints, candidateStore: options.candidateStore, logPath: options.logPath, reportId: options.reportId,
    discover: async () => [issue], runner: options.runner,
    provider: { kind: 'deterministic', propose: async ({ task }) => {
      if (task.path !== plan.path || task.issueKeys.length !== 1 || task.issueKeys[0] !== plan.issueKey) throw new Error('Finding changed');
      return proposeDeterministicRepair({ rule: plan.rule, path: plan.path, source, originalSha256: plan.sourceSha256, line: plan.line });
    } },
  });
  return { plan, ...result, report: { ...result.report, repairKind: 'deterministic' as const } };
}
