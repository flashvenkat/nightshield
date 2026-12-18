import { renderMorningHandover } from './morning-handover.js';

// Read-only CLI. The caller must serialize log access and protect stdout.
async function main(): Promise<void> {
  const [operationId, logPath, ...extra] = process.argv.slice(2);
  if (!operationId || !logPath || extra.length) throw new Error('Expected operation identifier and log path');
  process.stdout.write(await renderMorningHandover(operationId, logPath));
}

main().catch(() => {
  process.stderr.write('Handover unavailable; check the log and reconcile manually.\n');
  process.exitCode = 1;
});
