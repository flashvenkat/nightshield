import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LocalCheckpointStore } from '../../src/checkpoints.js';
import { runLoggedOvernight } from '../../src/logged-overnight.js';

const dir = process.argv[2];
try {
  await runLoggedOvernight({
    runId: 'crash-run', operationId: 'crash-operation', logPath: join(dir, 'events'),
    store: new LocalCheckpointStore(dir), durationMs: 100, intervalMs: 0, maxCycles: 1,
    clock: () => 0, wait: async () => {}, timestamp: () => '2026-01-01T00:00:00.000Z',
    task: async () => {
      await writeFile(join(dir, 'effect'), 'effect', { flag: 'wx' });
      process.stdout.write('EFFECT\n');
      await new Promise<void>(() => { setInterval(() => {}, 60_000); });
    },
  });
  process.exitCode = 2;
} catch {
  process.stdout.write('REFUSED\n');
}
