import type { ReadStream } from 'node:tty';
import { DurableProviderStop } from './durable-provider-stop.js';
import { DurableRequestBudget } from './durable-request-budget.js';
import { GeminiRelay } from './gemini-relay.js';
import { readProviderCredential } from './provider-credential.js';

/**
 * Construct a fixed-model host relay from hidden terminal input. The caller must
 * control the host, terminal, fence directory and all consumers of the relay.
 * Never pass the terminal or credential to an untrusted process. The required
 * lifetime request cap is not a billing guarantee or permission to launch.
 * This function does not start an IPC server, subprocess, or provider request.
 */
export async function provisionHostRelay(input: ReadStream, fenceDirectory: string, maxRequests: number): Promise<GeminiRelay> {
  // Reject invalid local configuration before requesting secret input.
  try {
    new DurableProviderStop(fenceDirectory);
    new DurableRequestBudget(fenceDirectory, maxRequests);
  } catch { throw new Error('Invalid provider fence or request budget'); }
  const credential = await readProviderCredential(input);
  return new GeminiRelay(credential, fenceDirectory, maxRequests);
}
