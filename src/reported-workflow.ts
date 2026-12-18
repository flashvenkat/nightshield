import { createHash } from 'node:crypto';
import { appendExecutionEvent, createMorningReport, readExecutionLog, type ExecutionEvent } from './execution-report.js';
import { groupIssues, runDiscoveryWorkflow, type RepairTask } from './workflow.js';

type WorkflowOptions = Parameters<typeof runDiscoveryWorkflow>[0];

/**
 * Adds a local observation log around the existing Omega workflow. The caller
 * must exclusively control and serialize the private log directory, use a fresh
 * non-sensitive operation ID per run, and reconcile partial/failed writes.
 * Events describe callbacks, not proof of isolation, billing safety or repair.
 * A failed run after entering the worker is always marked for reconciliation.
 */
export async function runReportedWorkflow(options: WorkflowOptions & { logPath: string; reportId: string }) {
  const { logPath, reportId, ...workflowOptions } = options;
  let workerEntered = false;
  let handoffClaimFailed = false;
  const record = async (event: Omit<Extract<ExecutionEvent, { type: 'run_started' | 'run_completed' | 'run_failed' | 'reconciliation_required' }>, 'version' | 'operationId' | 'timestamp'> | { type: 'discovery_completed'; taskCount: number } | { type: 'task_started' | 'task_verified' | 'task_failed'; taskId: string }) => {
    await appendExecutionEvent(logPath, { version: 1, operationId: reportId, timestamp: new Date().toISOString(), ...event });
  };
  const taskId = (task: RepairTask) => createHash('sha256').update(JSON.stringify([task.projectKey, task.baseCommit, task.path, task.issueKeys])).digest('hex');
  await record({ type: 'run_started' });
  try {
    const workflow = await runDiscoveryWorkflow({
      ...workflowOptions,
      onHandoffClaimFailure: () => {
        handoffClaimFailed = true;
        workflowOptions.onHandoffClaimFailure?.();
      },
      discover: async () => {
        const issues = await workflowOptions.discover();
        await record({ type: 'discovery_completed', taskCount: groupIssues(workflowOptions.projectKey, workflowOptions.baseCommit, issues).length });
        return issues;
      },
      worker: async task => {
        await record({ type: 'task_started', taskId: taskId(task) });
        workerEntered = true;
        try { await workflowOptions.worker(task); }
        catch (error) { await record({ type: 'task_failed', taskId: taskId(task) }); throw error; }
      },
      verify: async task => {
        try { await workflowOptions.verify(task); }
        catch (error) { await record({ type: 'task_failed', taskId: taskId(task) }); throw error; }
        await record({ type: 'task_verified', taskId: taskId(task) });
      },
    });
    await record({ type: workflow.status === 'succeeded' ? 'run_completed' : workerEntered || handoffClaimFailed ? 'reconciliation_required' : 'run_failed' });
    return { workflow, report: createMorningReport(reportId, await readExecutionLog(logPath)) };
  } catch (error) {
    try { await record({ type: workerEntered || handoffClaimFailed ? 'reconciliation_required' : 'run_failed' }); }
    catch { /* A failed log needs manual reconciliation; never expose its contents. */ }
    throw error;
  }
}
