import { describe, expect, it, vi } from 'vitest';
import { ProviderStop } from '../src/provider-stop.js';

describe('provider stop guard', () => {
  it.each([402, 429, 500, 302, 0, NaN])('permanently stops after HTTP %s', async (status) => {
    const guard = new ProviderStop();
    const request = vi.fn().mockResolvedValue({ status });
    await expect(guard.send(request)).rejects.toThrow('Provider stopped');
    await expect(guard.send(request)).rejects.toThrow('Provider stopped');
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('does not pass a transport error or its potentially sensitive message to the caller', async () => {
    const guard = new ProviderStop();
    await expect(guard.send(async () => { throw new Error('sensitive'); })).rejects.toThrow('Provider stopped after request failure');
    await expect(guard.send(async () => ({ status: 200 }))).rejects.toThrow('Provider stopped');
  });
  it('stops if inspecting a response throws', async () => {
    const guard = new ProviderStop();
    await expect(guard.send(async () => ({ get status(): number { throw new Error('sensitive'); } }))).rejects.toThrow('Provider stopped after request failure');
    await expect(guard.send(async () => ({ status: 200 }))).rejects.toThrow('Provider stopped');
  });
  it('serializes concurrent requests so a quota response prevents the next send', async () => {
    const guard = new ProviderStop();
    let finish!: (value: { status: number }) => void;
    const first = guard.send(() => new Promise<{ status: number }>((resolve) => { finish = resolve; }));
    const secondRequest = vi.fn().mockResolvedValue({ status: 200 });
    const second = guard.send(secondRequest);
    await Promise.resolve();
    finish({ status: 429 });
    await expect(first).rejects.toThrow('Provider stopped');
    await expect(second).rejects.toThrow('Provider stopped');
    expect(secondRequest).not.toHaveBeenCalled();
  });
  it('allows a later request after a successful response', async () => {
    const guard = new ProviderStop();
    await expect(guard.send(async () => ({ status: 200 }))).resolves.toEqual({ status: 200 });
    await expect(guard.send(async () => ({ status: 201 }))).resolves.toEqual({ status: 201 });
  });
});
