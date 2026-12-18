import { mkdtempSync, rmSync, symlinkSync, chmodSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parsePositiveJsonContentLength,
  prepareBrokerRequestSocket,
  sendBrokerJsonError,
  validatePrivateSocketPath,
} from '../src/broker-http-utils.js';

const tempDirs: string[] = [];

function makeTempDir(mode: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'ns-broker-utils-'));
  chmodSync(dir, mode);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('broker-http-utils', () => {
  it('validates private 0700 Linux socket directories and rejects unsafe paths', () => {
    const privateDir = makeTempDir(0o700);
    expect(() => validatePrivateSocketPath(join(privateDir, 'broker.sock'))).not.toThrow();

    expect(() => validatePrivateSocketPath('relative/broker.sock')).toThrow('Absolute Linux socket path required');
    expect(() => validatePrivateSocketPath(`${privateDir}/a/../broker.sock`)).toThrow('Absolute Linux socket path required');
    expect(() => validatePrivateSocketPath(`${privateDir}/bad\0.sock`)).toThrow('Absolute Linux socket path required');

    const wideDir = makeTempDir(0o755);
    expect(() => validatePrivateSocketPath(join(wideDir, 'broker.sock'))).toThrow(
      'Private 0700 socket directory owned by current user required'
    );

    const linkParent = makeTempDir(0o700);
    const linkDir = join(linkParent, 'sym');
    symlinkSync(privateDir, linkDir);
    expect(() => validatePrivateSocketPath(join(linkDir, 'broker.sock'))).toThrow(
      'Private 0700 socket directory owned by current user required'
    );
  });

  it('writes JSON error responses or destroys already-sent streams', () => {
    const writeHead = vi.fn();
    const end = vi.fn();
    const destroy = vi.fn();
    const freshRes = { headersSent: false, destroyed: false, writeHead, end, destroy } as unknown as ServerResponse;

    sendBrokerJsonError(freshRes, 400, { error: 'Bad request' });
    expect(writeHead).toHaveBeenCalledWith(400, { 'content-type': 'application/json', connection: 'close' });
    expect(end).toHaveBeenCalledWith(JSON.stringify({ error: 'Bad request' }));
    expect(destroy).not.toHaveBeenCalled();

    const sentRes = { headersSent: true, destroyed: false, writeHead: vi.fn(), end: vi.fn(), destroy } as unknown as ServerResponse;
    sendBrokerJsonError(sentRes, 500, { error: 'Late' });
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('enforces one-request-per-socket and clears header timers', () => {
    const timer = setTimeout(() => {}, 10_000);
    const destroy = vi.fn();
    const req = { socket: { handled: false, headerTimer: timer, destroy } } as unknown as IncomingMessage;

    const first = prepareBrokerRequestSocket(req);
    expect(first).not.toBeNull();
    expect(first?.handled).toBe(true);
    expect(destroy).not.toHaveBeenCalled();

    const second = prepareBrokerRequestSocket(req);
    expect(second).toBeNull();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('parses positive JSON content-length headers and rejects invalid inputs', () => {
    const makeReq = (headers: Record<string, string | undefined>) => ({ headers }) as unknown as IncomingMessage;

    expect(parsePositiveJsonContentLength(makeReq({ 'content-type': 'text/plain', 'content-length': '12' }))).toBeNaN();
    expect(parsePositiveJsonContentLength(makeReq({ 'content-type': 'application/json', 'content-length': '0' }))).toBeNaN();
    expect(parsePositiveJsonContentLength(makeReq({ 'content-type': 'application/json', 'content-length': '012' }))).toBeNaN();
    expect(parsePositiveJsonContentLength(makeReq({ 'content-type': 'application/json' }))).toBeNaN();
    expect(
      parsePositiveJsonContentLength(makeReq({ 'content-type': 'application/json; charset=utf-8', 'content-length': '128' }))
    ).toBe(128);
  });
});
