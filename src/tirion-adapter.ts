import { spawn } from 'node:child_process';

/** Local compatibility adapter only; it does not provide a security sandbox. */
export async function runTirionFixture(command: string, prefix: readonly string[], task: string, cwd: string, timeoutMs = 5_000): Promise<{ code: number | null; stdout: string }> {
  if (!task.trim()) throw new Error('Task must not be empty');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error('Invalid timeout');
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...prefix, '--prompt', task, '--prompt-permission-mode', 'fail-on-ask', '--format', 'result-json'], {
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: false,
    });
    let stdout = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 65_536) child.kill('SIGKILL');
    });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error('Worker timed out'));
      if (stdout.length > 65_536) return reject(new Error('Worker output exceeded limit'));
      resolve({ code, stdout });
    });
  });
}
