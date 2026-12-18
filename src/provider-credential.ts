import type { ReadStream } from 'node:tty';

const MAX_BYTES = 512;
const TIMEOUT_MS = 60_000;

/**
 * Read one broker credential in the trusted host process. Pass an already-open,
 * exclusively owned tty.ReadStream, initially paused, empty and in its default
 * (non-raw) terminal mode. No other reader, writer, terminal-mode controller or
 * untrusted code may access the terminal or stream during this operation. The
 * caller must arrange any prompt separately, without including the credential,
 * and should instruct the user to type only after this function is called.
 *
 * Node's documented tty.ReadStream.setRawMode(true) disables terminal echo;
 * setRawMode(false) returns it to its default mode. isRaw does not report modes
 * established outside Node, so the caller must establish the default-mode
 * precondition independently. See https://nodejs.org/api/tty.html#readstreamsetrawmodemode
 * and https://nodejs.org/api/tty.html#readstreamisraw. This does not protect
 * against a compromised terminal, host, debugger, or other terminal readers.
 * No arbitrary prior terminal settings can be saved/restored with these APIs.
 * The stream is left paused. Restoration is attempted on every exit after a
 * raw-mode attempt; an OS/TTY failure can prevent restoration and is reported.
 *
 * Input is limited to the broker's ASCII credential alphabet, 512 bytes and
 * 60 seconds. Enter submits, Ctrl-C/Ctrl-D cancel. Editing is not supported.
 * The returned string is only for immediate trusted ProviderBroker construction;
 * JavaScript strings cannot be reliably zeroed. This function performs no I/O
 * except reading the supplied terminal and changing its mode.
 */
export function readProviderCredential(input: ReadStream | null | undefined): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!input || input.isTTY !== true || input.isRaw !== false || input.destroyed ||
        input.readableFlowing === true || input.readableLength !== 0 || input.listenerCount('data') !== 0) {
      reject(new Error('A private, paused default-mode TTY is required'));
      return;
    }

    let value = '';
    let finished = false;
    let rawAttempted = false;
    let cleanupOk = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (success: boolean) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      try { input.pause(); } catch { cleanupOk = false; }
      if (rawAttempted) {
        try { input.setRawMode(false); } catch { cleanupOk = false; }
      }
      input.removeListener('data', onData);
      input.removeListener('end', onFailure);
      input.removeListener('close', onFailure);
      input.removeListener('error', onFailure);
      if (success && cleanupOk) resolve(value);
      else reject(new Error(cleanupOk ? 'Credential input failed' : 'Credential input or terminal restoration failed'));
      value = '';
    };
    const onFailure = () => {
      if (finished) cleanupOk = false;
      else finish(false);
    };
    const onData = (chunk: Buffer | string) => {
      // Work only with bytes. Encoded streams could transform input and are not accepted.
      if (!Buffer.isBuffer(chunk)) return finish(false);
      for (const byte of chunk) {
        if (byte === 10 || byte === 13) return finish(value.length > 0);
        if (!((byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) ||
              (byte >= 48 && byte <= 57) || byte === 45 || byte === 95) || value.length === MAX_BYTES) {
          return finish(false);
        }
        value += String.fromCharCode(byte);
      }
    };

    try {
      input.on('error', onFailure);
      input.on('end', onFailure);
      input.on('close', onFailure);
      // Pause explicitly before installing the data listener, which may resume a stream.
      input.pause();
      input.on('data', onData);
      rawAttempted = true;
      input.setRawMode(true);
      if (finished) return;
      timer = setTimeout(onFailure, TIMEOUT_MS);
      input.resume();
    } catch {
      finish(false);
    }
  });
}
