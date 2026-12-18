import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import { DurableProviderStop } from '../src/durable-provider-stop.js';

const roots: string[] = [];
function fixture(): string { const root = mkdtempSync(join(tmpdir(), 'nightshield-provider-fence-')); roots.push(root); return root; }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('durable provider stop', () => {
  it('releases the fence only after a successful response', async () => {
    const root = fixture(); const guard = new DurableProviderStop(root);
    await expect(guard.send(async () => ({ status: 200 }))).resolves.toEqual({ status: 200 });
    expect(readdirSync(root)).toEqual([]);
    await expect(guard.send(async () => ({ status: 204 }))).resolves.toEqual({ status: 204 });
  });
  it.each([402, 429, 500, 302])('retains a durable fence after HTTP %i', async status => {
    const root = fixture(); const guard = new DurableProviderStop(root);
    await expect(guard.send(async () => ({ status }))).rejects.toThrow('reconciliation');
    const request = vi.fn().mockResolvedValue({ status: 200 });
    await expect(new DurableProviderStop(root).send(request)).rejects.toThrow('reconciliation');
    expect(request).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual(['nightshield-provider.fence']);
  });
  it('retains the fence and masks transport errors', async () => {
    const root = fixture();
    await expect(new DurableProviderStop(root).send(async () => { throw new Error('sensitive'); })).rejects.toThrow('Provider stopped after request failure');
    await expect(new DurableProviderStop(root).send(async () => ({ status: 200 }))).rejects.toThrow('reconciliation');
  });
  it('rejects concurrent sends before a second request reaches the provider', async () => {
    const root = fixture(); const guard = new DurableProviderStop(root);
    let resolve!: (value: { status: number }) => void;
    const first = guard.send(() => new Promise<{ status: number }>(done => { resolve = done; }));
    const second = vi.fn().mockResolvedValue({ status: 200 });
    await expect(new DurableProviderStop(root).send(second)).rejects.toThrow('reconciliation');
    expect(second).not.toHaveBeenCalled();
    resolve({ status: 200 }); await first;
  });
  it('fences subsequent requests after the process is killed mid-request', async () => {
    const root = fixture();
    const source = readFileSync(new URL('../src/durable-provider-stop.ts', import.meta.url), 'utf8');
    const compiled = transpileModule(source, { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } }).outputText;
    writeFileSync(join(root, 'guard.mjs'), compiled);
    writeFileSync(join(root, 'child.mjs'), [
      "import { DurableProviderStop } from './guard.mjs';",
      "const guard = new DurableProviderStop(process.argv[2]);",
      "await guard.send(async () => { process.stdout.write('ready'); setInterval(() => {}, 1000); return await new Promise(() => {}); });",
    ].join('\n'));
    const child = spawn(process.execPath, [join(root, 'child.mjs'), root], { stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = once(child, 'exit');
    try {
      const ready = once(child.stdout, 'data');
      const timeout = new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('child did not become ready')), 5000); timer.unref(); });
      await Promise.race([ready, timeout]);
      child.kill('SIGKILL');
      const [, signal] = await exited;
      expect(signal).toBe('SIGKILL');
      const request = vi.fn().mockResolvedValue({ status: 200 });
      await expect(new DurableProviderStop(root).send(request)).rejects.toThrow('reconciliation');
      expect(request).not.toHaveBeenCalled();
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
  }, 10_000);
  it('rejects nonprivate directories', () => {
    const root = fixture(); chmodSync(root, 0o755);
    expect(() => new DurableProviderStop(root)).toThrow('Private provider fence');
  });
});
