import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LocalCheckpointStore } from '../../src/checkpoints.js';
import { terminateCgroupOnce } from '../../src/cgroup-termination-once.js';

const directory = process.argv[2];
const result = await terminateCgroupOnce(new LocalCheckpointStore(directory), 'crash-operation', {
  async kill() {
    await appendFile(join(directory, 'kills'), 'kill\n');
    process.stdout.write('KILL_STARTED\n');
    await new Promise<void>(() => {});
  },
  async readEvents() { return 'populated 0\n'; },
}, { timeoutMs: 60_000, pollIntervalMs: 1, maxReads: 1 });
process.stdout.write(`${JSON.stringify(result)}\n`);
