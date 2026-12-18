import { renderEvidenceDashboard } from './evidence-dashboard.js';

// Read-only CLI: callers choose where to store stdout and protect that destination.
// The log must not be concurrently modified. No server or workflow is started.
async function main(): Promise<void> {
  const [operationId, logPath, ...extra] = process.argv.slice(2);
  if (!operationId || !logPath || extra.length) {
    throw new Error('Expected operation identifier and log path');
  }
  process.stdout.write(await renderEvidenceDashboard(operationId, logPath));
}

main().catch(() => {
  process.stderr.write('Dashboard unavailable; check the log and reconcile manually.\n');
  process.exitCode = 1;
});
