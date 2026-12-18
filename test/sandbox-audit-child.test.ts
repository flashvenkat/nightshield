import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { readExecutionLog } from '../src/execution-report.js';

async function children(pid: number): Promise<number[]> {
  try { return (await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean).map(Number); }
  catch { return []; }
}
async function childWithArgument(pid: number, marker: string): Promise<number> {
  for (const child of await children(pid)) {
    try { if ((await readFile(`/proc/${child}/cmdline`, 'utf8')).split('\0').some(arg => arg.includes(marker))) return child; }
    catch { /* process exited */ }
  }
  return 0;
}

it.each(['cancel', 'controller-crash'] as const)('keeps the audit lock and reconciles a stopped child on %s', async mode => {
  await mkdir(resolve('.omega'), { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(resolve('.omega/sandbox-short-'));
  await writeFile(join(dir, 'events.jsonl'), '', { flag: 'wx', mode: 0o600 });
  const args = [resolve('node_modules/vite-node/vite-node.mjs'), resolve('src/sandbox-audit-short-cli.ts'), '--resume', dir];
  const first = spawn(process.execPath, args, { stdio: 'ignore', detached: true, env: { ...process.env,
    NODE_OPTIONS: `--import=${resolve('test/fixtures/stalled-audit-fetch.mjs')}`, NIGHTSHIELD_SYNTHETIC_STALL: '1' } });
  const exited = once(first, 'exit');
  let schedulerPid = 0; let auditPid = 0; let passed = false;
  try {
    for (let i = 0; i < 800; i++) {
      const state = await readExecutionLog(join(dir, 'events.jsonl')).catch(() => []);
      if (state.some(event => event.type === 'cycle_claimed')) {
        schedulerPid = await childWithArgument(first.pid!, '--worker');
        auditPid = schedulerPid ? await childWithArgument(schedulerPid, 'sandbox-audit-child-entry.ts') : 0;
        if (auditPid > 1) break;
      }
      if (first.exitCode !== null || first.signalCode !== null) break;
      await new Promise(resolveReady => setTimeout(resolveReady, 25));
    }
    expect(schedulerPid).toBeGreaterThan(1);
    expect(auditPid).toBeGreaterThan(1);
    expect((await children(first.pid!))).toContain(schedulerPid);
    expect((await children(schedulerPid))).toContain(auditPid);
    expect(await children(auditPid)).toEqual([]);
    process.kill(auditPid, 'SIGSTOP');
    if (mode === 'cancel') {
      expect(first.kill('SIGTERM')).toBe(true);
      expect((await exited)[0]).not.toBe(0);
      expect(spawnSync('/usr/bin/flock', ['-n', join(dir, 'scheduler.lock'), '/usr/bin/true']).status).toBe(0);
      const events = await readExecutionLog(join(dir, 'events.jsonl'));
      expect(events.some(event => event.type === 'cycle_claimed')).toBe(true);
      expect(events.some(event => event.type === 'run_completed')).toBe(false);
    } else {
      process.kill(schedulerPid, 'SIGKILL');
      expect((await exited)[0]).not.toBe(0);
      expect(spawnSync('/usr/bin/flock', ['-n', join(dir, 'scheduler.lock'), '/usr/bin/true']).status).toBe(1);
      process.kill(auditPid, 'SIGKILL');
      let released = false;
      for (let i = 0; i < 100; i++) {
        if (spawnSync('/usr/bin/flock', ['-n', join(dir, 'scheduler.lock'), '/usr/bin/true']).status === 0) { released = true; break; }
        await new Promise(resolveReady => setTimeout(resolveReady, 20));
      }
      expect(released).toBe(true);
    }
    passed = true;
  } finally {
    // The detached process group contains only this test's launched controller and children.
    if (first.pid) { try { process.kill(-first.pid, 'SIGKILL'); } catch { /* group already gone */ } }
    if (passed) await rm(dir, { recursive: true, force: true });
    else console.error(`Audit child test evidence retained: ${dir}`);
  }
}, 20_000);
