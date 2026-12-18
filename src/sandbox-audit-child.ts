import { spawn } from 'node:child_process';
import { fstatSync, lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Fixed trusted read-only audit child only, never a coding worker. The caller
 * must hold the OS lock for this private directory; a matching open descriptor
 * does not itself prove the lock is held. That descriptor is inherited so an
 * orphaned audit keeps the lock after controller death. A stop sends TERM then
 * KILL, but the promise settles only after the direct child exits. Kernel stalls,
 * malicious same-UID actors, remote effects and untrusted descendants are outside
 * this contract. Ambiguous results must retain fences and require reconciliation.
 */
export async function runSandboxAuditChild(directory: string, operationId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(operationId) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 25_000 || signal?.aborted) {
    throw new Error('Audit child unavailable');
  }
  let lockFd: number;
  try {
    const path = lstatSync(join(directory, 'scheduler.lock'));
    if (!path.isFile() || path.nlink !== 1) throw new Error();
    const matches = readdirSync('/proc/self/fd').map(Number).filter(fd => {
      if (!Number.isInteger(fd) || fd < 3) return false;
      try { const held = fstatSync(fd); return held.isFile() && held.dev === path.dev && held.ino === path.ino && held.nlink === 1; }
      catch { return false; }
    });
    if (matches.length !== 1) throw new Error();
    lockFd = matches[0];
  } catch { throw new Error('Audit lock unavailable'); }
  await new Promise<void>((resolveResult, reject) => {
    const child = spawn(process.execPath, ['--experimental-transform-types', '--import', resolve('src/audit-source-loader.mjs'), resolve('src/sandbox-audit-child-entry.ts'), directory, operationId],
      { stdio: ['ignore', 'ignore', 'ignore', lockFd] });
    let stopping = false;
    let spawned = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      try { child.kill('SIGTERM'); } catch { /* wait for exit, never claim termination */ }
      escalation = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* wait for exit */ } }, 1_000);
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    const cleanup = () => { clearTimeout(timer); if (escalation) clearTimeout(escalation); signal?.removeEventListener('abort', stop); };
    child.once('spawn', () => { spawned = true; });
    child.on('error', () => {
      if (!spawned) { cleanup(); reject(new Error('Audit child unavailable')); }
      else stopping = true; // A signalling error is not proof the child exited.
    });
    child.once('exit', (code, exitSignal) => {
      cleanup();
      if (!stopping && code === 0 && exitSignal === null) resolveResult();
      else reject(new Error('Audit child stopped; reconciliation required'));
    });
  });
}
