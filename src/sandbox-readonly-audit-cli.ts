import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { LocalCheckpointStore } from './checkpoints.js';
import { runSandboxReadonlyAudit } from './sandbox-readonly-audit.js';

// One public, read-only audit only. This does not start a worker or a scheduler.
// Run from the trusted NightShield root with a private, durable .omega directory.
async function main(): Promise<void> {
  if (process.argv.length !== 2) throw new Error('No arguments accepted');
  const directory = await mkdtemp(join(resolve('.omega'), 'sandbox-readonly-audit-'));
  const logPath = join(directory, 'events.jsonl');
  await writeFile(logPath, '', { flag: 'wx', mode: 0o600 });
  const id = randomUUID();
  try {
    const result = await runSandboxReadonlyAudit({ runId: id, operationId: id, logPath, store: new LocalCheckpointStore(directory) });
    process.stdout.write(`${JSON.stringify({ directory, report: result.report })}\n`);
  } catch {
    process.stderr.write(`Audit failed; retain and reconcile evidence in ${directory}\n`);
    process.exitCode = 1;
  }
}
main().catch(() => { process.stderr.write('Audit setup failed\n'); process.exitCode = 1; });
