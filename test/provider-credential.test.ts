import { EventEmitter } from 'node:events';
import type { ReadStream } from 'node:tty';
import childProcess from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readProviderCredential } from '../src/provider-credential.js';

// A mock only: no real terminal, credential, subprocess or provider is used.
class Terminal extends EventEmitter {
  isTTY = true;
  isRaw = false;
  destroyed = false;
  readableFlowing: boolean | null = false;
  readableLength = 0;
  modes: boolean[] = [];
  echo = true;
  failEnable = false;
  failRestore = false;
  emitRestoreError = false;
  setRawMode(mode: boolean) {
    this.modes.push(mode);
    this.isRaw = mode;
    this.echo = !mode;
    if (!mode && this.emitRestoreError) this.emit('error', new Error('dummy-secret'));
    if ((mode && this.failEnable) || (!mode && this.failRestore)) throw new Error('dummy-secret');
    return this;
  }
  pause() { this.readableFlowing = false; return this; }
  resume() { this.readableFlowing = true; return this; }
  send(s: string) { this.emit('data', Buffer.from(s)); }
  stream() { return this as unknown as ReadStream; }
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('host-only credential input', () => {
  it('disables echo before reading, returns the value, and restores the terminal', async () => {
    const spawn = vi.spyOn(childProcess, 'spawn');
    const exec = vi.spyOn(childProcess, 'exec');
    const terminal = new Terminal();
    const result = readProviderCredential(terminal.stream());
    expect(terminal.echo).toBe(false);
    terminal.send('dummy-');
    terminal.send('value_1\r');
    await expect(result).resolves.toBe('dummy-value_1');
    expect(terminal.modes).toEqual([true, false]);
    expect(terminal.echo).toBe(true);
    expect(terminal.readableFlowing).toBe(false);
    expect(terminal.listenerCount('data')).toBe(0);
    expect(terminal.listenerCount('error')).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('rejects absent, non-TTY, already raw, flowing or buffered input', async () => {
    await expect(readProviderCredential(null)).rejects.toThrow('TTY');
    for (const change of [
      (t: Terminal) => { t.isTTY = false; },
      (t: Terminal) => { t.isRaw = true; },
      (t: Terminal) => { t.readableFlowing = true; },
      (t: Terminal) => { t.readableLength = 1; },
      (t: Terminal) => { t.on('data', () => {}); },
    ]) {
      const terminal = new Terminal();
      change(terminal);
      await expect(readProviderCredential(terminal.stream())).rejects.toThrow('TTY');
      expect(terminal.modes).toEqual([]);
    }
  });

  it.each(['\r', 'bad secret\n', 'x'.repeat(513), 'x\x03', 'x\x04'])('rejects invalid input without revealing it', async (input) => {
    const terminal = new Terminal();
    const result = readProviderCredential(terminal.stream());
    terminal.send(input);
    await expect(result).rejects.toThrow('Credential input failed');
    expect(terminal.modes).toEqual([true, false]);
    expect(terminal.echo).toBe(true);
  });

  it('accepts the maximum length', async () => {
    const terminal = new Terminal();
    const result = readProviderCredential(terminal.stream());
    terminal.send('a'.repeat(512) + '\n');
    await expect(result).resolves.toHaveLength(512);
  });

  it.each(['error', 'end', 'close'])('cleans up on %s without exposing underlying errors', async (event) => {
    const terminal = new Terminal();
    const result = readProviderCredential(terminal.stream());
    terminal.emit(event, new Error('dummy-secret'));
    await expect(result).rejects.toThrow(/^Credential input failed$/);
    expect(terminal.modes).toEqual([true, false]);
    expect(terminal.listenerCount('data')).toBe(0);
    expect(terminal.echo).toBe(true);
  });

  it('times out and restores mode', async () => {
    vi.useFakeTimers();
    const terminal = new Terminal();
    const result = readProviderCredential(terminal.stream());
    const rejection = expect(result).rejects.toThrow('Credential input failed');
    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;
    expect(terminal.modes).toEqual([true, false]);
    expect(terminal.echo).toBe(true);
  });

  it('attempts restoration even if enabling raw mode throws', async () => {
    const terminal = new Terminal();
    terminal.failEnable = true;
    await expect(readProviderCredential(terminal.stream())).rejects.toThrow(/^Credential input failed$/);
    expect(terminal.modes).toEqual([true, false]);
    expect(terminal.echo).toBe(true);
  });

  it('reports a synchronous error event during restoration', async () => {
    const terminal = new Terminal();
    terminal.emitRestoreError = true;
    const result = readProviderCredential(terminal.stream());
    terminal.send('dummy-value\n');
    await expect(result).rejects.toThrow(/^Credential input or terminal restoration failed$/);
  });

  it('reports restoration failure rather than returning a credential', async () => {
    const terminal = new Terminal();
    terminal.failRestore = true;
    const result = readProviderCredential(terminal.stream());
    terminal.send('dummy-value\n');
    await expect(result).rejects.toThrow(/^Credential input or terminal restoration failed$/);
    expect(terminal.modes).toEqual([true, false]);
    expect(terminal.listenerCount('data')).toBe(0);
  });
});
