import { z } from 'zod';
import type { SubagentProfile } from '@future-agi/omega-core';
import { isAbsolute } from 'node:path';

/**
 * Build an offline compatibility fixture only. Neither this environment object nor
 * Tirion's offline flag isolates a process: sandbox implementations may inherit or
 * override environment variables, and shell commands can still access the network.
 * Do not pass this profile to a real runner.
 */
export function buildTirionProfile(options: { executable: string; worktree: string; promptFile: string; providerProfile: string; model: string; timeoutSeconds: number }): SubagentProfile {
  if (![options.executable, options.worktree, options.promptFile].every((path) => isAbsolute(path) && !path.includes('\0'))) throw new Error('Absolute worker paths required');
  if (options.providerProfile !== 'google' || options.model !== 'gemini-3.8-flash') throw new Error('Only the selected Google Gemini model is permitted');
  if (!Number.isInteger(options.timeoutSeconds) || options.timeoutSeconds < 1 || options.timeoutSeconds > 900) throw new Error('Invalid worker timeout');
  return {
    id: 'nightshield-engineer', name: 'NightShield Engineer', runtime: 'code-agent', command: options.executable,
    args: ['--cd', options.worktree, '--mode', 'build', '--build-provider-profile', options.providerProfile, '--build-base-model', options.model, '--access-profile', 'nightshield-engineer', '--prompt-permission-mode', 'fail-on-ask', '--format', 'result-json', '--timeout', String(options.timeoutSeconds), '--prompt', `@${options.promptFile}`],
    cwd: options.worktree, timeoutMs: (options.timeoutSeconds + 10) * 1000,
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', TIRION_OFFLINE: '1' },
  };
}

/**
 * Offline compatibility fixture for tests only. This does not launch Tirion or
 * verify the local model, endpoint, routing, process isolation, or egress. In
 * particular TIRION_OFFLINE is not an OS-enforced no-cloud boundary. Do not
 * pass this profile to a real runner; the secure launcher remains unavailable.
 */
export function buildOllamaTirionProfileFixture(options: { executable: string; worktree: string; promptFile: string; timeoutSeconds: number }): SubagentProfile {
  if (![options.executable, options.worktree, options.promptFile].every(path => isAbsolute(path) && !path.includes('\0')) ||
      !Number.isInteger(options.timeoutSeconds) || options.timeoutSeconds < 1 || options.timeoutSeconds > 900) {
    throw new Error('Invalid local compatibility fixture options');
  }
  return {
    id: 'nightshield-ollama-fixture', name: 'NightShield Ollama fixture', runtime: 'code-agent', command: options.executable,
    args: ['--cd', options.worktree, '--mode', 'build', '--build-provider-profile', 'ollama', '--build-base-model', 'qwen2.5-coder:7b-instruct-q4_K_M',
      '--no-subagents', '--max-model-requests', '4', '--shell-sandbox', 'required', '--prompt-permission-mode', 'fail-on-ask',
      '--format', 'result-json', '--timeout', String(options.timeoutSeconds), '--prompt', `@${options.promptFile}`],
    cwd: options.worktree, timeoutMs: (options.timeoutSeconds + 10) * 1000,
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', TIRION_OFFLINE: '1' },
  };
}

/**
 * Implementation prerequisites, not a check of the host or a readiness attestation.
 * No caller-supplied booleans can turn these into permission to launch. The
 * fixed-endpoint relay covers one observed wire case but is not integrated here.
 */
export function getSecureTirionLaunchPrerequisites(): Readonly<{
  ready: false;
  blockers: readonly string[];
}> {
  return Object.freeze({
    ready: false as const,
    blockers: Object.freeze([
      'An enforced process and filesystem isolation boundary that excludes credentials is not implemented',
      'Provider-only network egress enforcement is not implemented',
      'A Tirion-compatible, authenticated provider broker integration is not implemented',
      'Provider billing and quota controls have not been independently verified',
      'Readiness checks and explicit authorization for live repair are not integrated',
    ]),
  });
}

/** No launch until the above boundaries are actually implemented and verified. */
export async function launchTirionSecurely(): Promise<never> {
  throw new Error(`Secure Tirion launch unavailable: ${getSecureTirionLaunchPrerequisites().blockers.join('; ')}`);
}

/** Documented result-json fields; never expose provider or result content in errors. */
const ResultSchema = z.object({ exit_code: z.number().int(), exit_classification: z.enum(['success', 'incomplete', 'structured_output_invalid', 'cancelled', 'permission_fail', 'connection_lost', 'budget_cap', 'failure']) }).passthrough();

export function validateTirionResult(stdout: string, processExitCode: number | null): void {
  if (Buffer.byteLength(stdout, 'utf8') > 1_000_000) throw new Error('Tirion result exceeds size limit');
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { throw new Error('Malformed Tirion result'); }
  const parsed = ResultSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid Tirion result');
  const result = parsed.data;
  if (processExitCode !== 0 || result.exit_code !== 0 || result.exit_classification !== 'success') throw new Error(`Tirion did not succeed: ${result.exit_classification}`);
}

/** Conservative diff precheck; this is not a substitute for a sandbox or secret scanner. */
export function checkDiff(allowedPath: string, changedPaths: readonly string[], diff: string): void {
  if (!/^src\/[A-Za-z0-9_./-]+\.ts$/.test(allowedPath) || allowedPath.split('/').includes('..')) throw new Error('Unsafe allowed path');
  if (changedPaths.length !== 1 || changedPaths[0] !== allowedPath) throw new Error('Unauthorized changed files');
  if (!diff || Buffer.byteLength(diff, 'utf8') > 1_000_000 || /^(?:Binary files|GIT binary patch|new file mode|deleted file mode|rename (?:from|to)|copy (?:from|to))/m.test(diff)) throw new Error('Unsupported diff');
  const additions = diff.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).join('\n');
  if (/\b(?:NOSONAR|sonar\.issue\.ignore|eslint-disable|@ts-ignore|@ts-nocheck)\b|(?:BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY)|(?:password|secret|token|api[_-]?key)\s*[:=]\s*['"][^'"]{8,}/i.test(additions)) throw new Error('Unsafe diff content');
}
