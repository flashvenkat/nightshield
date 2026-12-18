import { mkdtemp, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { LocalCheckpointStore } from '../src/checkpoints.js';
import { runHostSupervisorFixture } from '../src/host-supervisor-fixture.js';

// Explicit opt-in: creates one transient user unit for fixed /usr/bin/sleep only.
// No repair, inference, network access, or arbitrary command is permitted.
it.runIf(process.env.NIGHTSHIELD_HOST_SUPERVISOR_SMOKE === '1').each([false, true])('runs the fixed systemd fixture with bubblewrap=%s once and retains a replay fence', async bubblewrap => {
  const directory = await mkdtemp(join(tmpdir(), 'nightshield-host-fixture-'));
  let completed = false;
  try {
    const input = { operationId: randomUUID(), sleepSeconds: 1, bubblewrap };
    const first = await runHostSupervisorFixture(new LocalCheckpointStore(directory), input);
    expect(first).toEqual({ state: 'observed-completion' });
    expect(await runHostSupervisorFixture(new LocalCheckpointStore(directory), input)).toEqual({ state: 'ambiguous' });
    completed = true;
  } finally {
    if (completed) await rm(directory, { recursive: true, force: true });
    else console.error(`Host fixture evidence retained for reconciliation: ${directory}`);
  }
}, 30_000);

it.runIf(process.env.NIGHTSHIELD_HOST_SUPERVISOR_SMOKE === '1')('does not replay a fixed service after the local controller is killed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nightshield-host-crash-'));
  const operationId = randomUUID();
  const key = JSON.stringify(['nightshield.host-supervisor-fixture.v1', operationId]);
  const unit = `nightshield-fixture-${createHash('sha256').update(key).digest('hex')}.service`;
  const args = ['node_modules/vite-node/vite-node.mjs', 'test/fixtures/host-supervisor-crash-child.ts', directory, operationId];
  const runFile = promisify(execFile);
  const state = async () => {
    try {
      const { stdout } = await runFile('/usr/bin/systemctl', ['--user', 'show', unit, '--property=ActiveState', '--value'], { timeout: 2000 });
      return stdout.trim();
    } catch { return ''; }
  };
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
  let completed = false;
  try {
    let active = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await state() === 'active') { active = true; break; }
      if (child.exitCode !== null || child.signalCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(active).toBe(true);
    const exited = once(child, 'exit');
    expect(child.kill('SIGKILL')).toBe(true);
    expect((await exited)[1]).toBe('SIGKILL');
    const restarted = await runFile(process.execPath, args, { timeout: 10_000 });
    expect(JSON.parse(restarted.stdout)).toEqual({ state: 'ambiguous' });
    let ended = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      const current = await state();
      if (current === 'inactive' || current === 'failed') { ended = true; break; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(ended).toBe(true);
    completed = true;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (completed) await rm(directory, { recursive: true, force: true });
    else console.error(`Host crash fixture evidence retained for reconciliation: ${directory}; unit: ${unit}`);
  }
}, 30_000);
