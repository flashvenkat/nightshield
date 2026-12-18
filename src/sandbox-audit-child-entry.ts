import { join } from 'node:path';
import { LocalCheckpointStore } from './checkpoints.js';
import { runSandboxReadonlyAudit } from './sandbox-readonly-audit.js';

// Trusted internal entry point; fd 3 is the scheduler's inherited OS lock.
async function main(): Promise<void> {
  const [directory, operationId, ...extra] = process.argv.slice(2);
  if (!directory || !/^[a-f0-9]{64}$/.test(operationId ?? '') || extra.length) throw new Error('Invalid audit child');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  try {
    await runSandboxReadonlyAudit({ runId: operationId, operationId, logPath: join(directory, 'events.jsonl'), store: new LocalCheckpointStore(directory), signal: controller.signal });
  } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
}
main().catch(() => { process.exitCode = 1; });
