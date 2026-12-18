import { LocalCheckpointStore } from '../../src/checkpoints.js';
import { runHostSupervisorFixture } from '../../src/host-supervisor-fixture.js';

const [directory, operationId] = process.argv.slice(2);
const result = await runHostSupervisorFixture(new LocalCheckpointStore(directory), { operationId, sleepSeconds: 5, bubblewrap: true });
process.stdout.write(`${JSON.stringify(result)}\n`);
