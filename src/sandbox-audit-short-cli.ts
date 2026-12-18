import { spawn } from 'node:child_process';
import { mkdtemp, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { runSandboxAuditSchedule } from './sandbox-audit-schedule.js';

// Restricted read-only entry point. A six-hour run needs separate owner approval.
// The trusted operator controls .omega,
// its ancestors and other same-UID processes; this is not an isolation boundary.
// A direct library/--worker invocation bypasses this wrapper's OS lock.
async function privateRoot(): Promise<string> {
  const root = await realpath(resolve('.omega'));
  const s = await stat(root);
  if (!s.isDirectory() || s.uid !== process.getuid?.() || (s.mode & 0o7777) !== 0o700) throw new Error('Invalid evidence root');
  return root;
}
async function privateDirectory(root: string, supplied: string, long: boolean): Promise<string> {
  const dir = await realpath(supplied);
  const s = await stat(dir);
  if (dirname(dir) !== root || !basename(dir).startsWith(long ? 'sandbox-long-' : 'sandbox-short-') || !s.isDirectory() ||
      s.uid !== process.getuid?.() || (s.mode & 0o7777) !== 0o700) throw new Error('Invalid evidence directory');
  return dir;
}
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const long = args.at(-1) === '--six-hour';
  if (long) args.pop();
  const root = await privateRoot();
  if (args[0] === '--worker' && args.length === 2) {
    const directory = await privateDirectory(root, args[1], long);
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    process.stderr.write('Read-only scheduler ready\n');
    try {
      const result = await runSandboxAuditSchedule({ directory, runId: basename(directory),
        durationMs: long ? 6 * 60 * 60 * 1000 : 30_000, intervalMs: long ? 15 * 60 * 1000 : 20_000,
        maxCycles: long ? 25 : 2, signal: controller.signal, clockPolicy: long ? 'boot' : 'wall',
        onWaiting: () => process.stderr.write('Read-only scheduler waiting\n'), useAuditChild: true });
      process.stdout.write(`${JSON.stringify({ directory, ...result })}\n`);
    } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
    return;
  }
  let directory: string;
  if (args.length === 1 && args[0] === '--new') {
    directory = await mkdtemp(join(root, long ? 'sandbox-long-' : 'sandbox-short-'));
    await writeFile(join(directory, 'events.jsonl'), '', { flag: 'wx', mode: 0o600 });
  } else if (args.length === 2 && args[0] === '--resume') {
    directory = await privateDirectory(root, args[1], long);
  } else throw new Error('Use --new or --resume DIRECTORY, optionally --six-hour');
  process.stderr.write(`Evidence directory: ${directory}\n`);
  // -F execs the worker with the held lock descriptor still open. The worker
  // finds that descriptor by inode and passes it to its read-only audit child.
  const child = spawn('/usr/bin/flock', ['-n', '-F', '-E', '75', join(directory, 'scheduler.lock'), process.execPath,
    resolve('node_modules/vite-node/vite-node.mjs'), resolve('src/sandbox-audit-short-cli.ts'), '--worker', directory, ...(long ? ['--six-hour'] : [])], { stdio: 'inherit' });
  const forward = (signal: NodeJS.Signals) => { try { child.kill(signal); } catch { /* already exited */ } };
  const onInt = () => forward('SIGINT'); const onTerm = () => forward('SIGTERM');
  process.on('SIGINT', onInt); process.on('SIGTERM', onTerm);
  try {
    const status = await new Promise<number>((resolveStatus, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolveStatus(signal ? 1 : code ?? 1));
    });
    if (status !== 0) process.exitCode = status;
  } finally { process.off('SIGINT', onInt); process.off('SIGTERM', onTerm); }
}
main().catch(() => { process.stderr.write('Read-only audit unavailable; retain and reconcile evidence.\n'); process.exitCode = 1; });
