// Synthetic PTY probe only; no real credential is used or printed.
import { readProviderCredential } from '../../src/provider-credential.ts';

process.stdin.pause();
const pending = readProviderCredential(process.stdin);
process.stdout.write('READY\n');
const result = await pending;
if (result !== 'dummy_terminal_probe_1') throw new Error('Synthetic input mismatch');
process.stdout.write('COMPLETE\n');
