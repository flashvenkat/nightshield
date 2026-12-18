import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { readExecutionLog } from '../src/execution-report.js';

// Explicit opt-in: two public read-only Sonar audit cycles, never a six-hour run.
// The uniquely created private evidence directory is retained on all outcomes.
it.runIf(process.env.NIGHTSHIELD_LIVE_AUDIT === '1')('recovers a killed real read-only audit scheduler without replaying its completed cycle', async () => {
  const dir = await mkdtemp(resolve('.omega/sandbox-schedule-proof-'));
  console.log(`Read-only schedule evidence retained: ${dir}`);
  await writeFile(join(dir, 'events.jsonl'), '', { flag: 'wx', mode: 0o600 });
  const args = [resolve('node_modules/vite-node/vite-node.mjs'), resolve('test/fixtures/sandbox-audit-schedule-child.ts'), dir];
  const first = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'ignore'] });
  let second: ReturnType<typeof spawn> | undefined;
  try {
    let observed = false;
    for (let i = 0; i < 300; i++) {
      try { observed = (await readExecutionLog(join(dir, 'events.jsonl'))).filter(event => event.type === 'run_completed').length === 1; } catch { /* observer may see an append in progress */ }
      if (observed || first.exitCode !== null || first.signalCode !== null) break;
      await new Promise(resolveReady => setTimeout(resolveReady, 25));
    }
    expect(observed).toBe(true);
    const exited = once(first, 'exit');
    expect(first.kill('SIGKILL')).toBe(true);
    expect((await exited)[1]).toBe('SIGKILL');
    second = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    second.stdout!.on('data', chunk => { output += String(chunk); });
    const [code] = await once(second, 'exit');
    expect(code).toBe(0);
    expect(JSON.parse(output)).toEqual({ stopReason: 'cycle-limit', completed: 2 });
    const events = await readExecutionLog(join(dir, 'events.jsonl'));
    expect(events).toHaveLength(11);
    expect(events.filter(event => event.type === 'recovery_observed')).toHaveLength(1);
    expect(new Set(events.filter(event => event.type === 'run_completed').map(event => event.operationId)).size).toBe(2);
  } finally {
    if (first.exitCode === null && first.signalCode === null) first.kill('SIGKILL');
    if (second && second.exitCode === null && second.signalCode === null) second.kill('SIGKILL');
  }
}, 20_000);
