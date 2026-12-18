import { describe, expect, it } from 'vitest';
import { buildOllamaTirionProfileFixture, buildTirionProfile, checkDiff, getSecureTirionLaunchPrerequisites, launchTirionSecurely, validateTirionResult } from '../src/engineer.js';

describe('Tirion profile construction', () => {
  const options = { executable: '/opt/tirion', worktree: '/work/repo', promptFile: '/work/prompt.txt', providerProfile: 'google', model: 'gemini-3.8-flash', timeoutSeconds: 60 };
  it('selects explicit provider and model, fail-on-ask and a bounded timeout', () => {
    const profile = buildTirionProfile(options);
    expect(profile.command).toBe('/opt/tirion');
    expect(profile.args).toEqual(expect.arrayContaining(['--build-provider-profile', 'google', '--build-base-model', 'gemini-3.8-flash', '--access-profile', 'nightshield-engineer', '--prompt-permission-mode', 'fail-on-ask', '--timeout', '60', '--prompt', '@/work/prompt.txt']));
    expect(profile.timeoutMs).toBe(70_000);
    expect(profile.env).toEqual({ PATH: '/usr/bin:/bin', HOME: '/nonexistent', TIRION_OFFLINE: '1' });
  });
  it.each([{ ...options, providerProfile: '' }, { ...options, model: '' }, { ...options, providerProfile: 'other' }, { ...options, model: 'other' }, { ...options, executable: 'tirion' }, { ...options, timeoutSeconds: 901 }])('rejects incomplete or unsafe configuration', (candidate) => {
    expect(() => buildTirionProfile(candidate)).toThrow();
  });
});

describe('Ollama compatibility fixture', () => {
  const options = { executable: '/opt/tirion', worktree: '/work/repo', promptFile: '/work/prompt.txt', timeoutSeconds: 60 };
  it('constructs a bounded local-model profile without starting a process', () => {
    const profile = buildOllamaTirionProfileFixture(options);
    expect(profile.args).toEqual(expect.arrayContaining(['--build-provider-profile', 'ollama', '--build-base-model', 'qwen2.5-coder:7b-instruct-q4_K_M', '--no-subagents', '--max-model-requests', '4', '--shell-sandbox', 'required', '--prompt-permission-mode', 'fail-on-ask', '--prompt', '@/work/prompt.txt']));
    expect(profile.env).toEqual({ PATH: '/usr/bin:/bin', HOME: '/nonexistent', TIRION_OFFLINE: '1' });
    expect(profile.timeoutMs).toBe(70_000);
  });
  it.each([{ ...options, executable: 'tirion' }, { ...options, worktree: '/work/\0repo' }, { ...options, timeoutSeconds: 0 }, { ...options, timeoutSeconds: 901 }])('rejects invalid fixture options', candidate => {
    expect(() => buildOllamaTirionProfileFixture(candidate)).toThrow();
  });
});

describe('secure launch', () => {
  it('reports immutable, implementation-level blockers without inspecting the host', () => {
    const status = getSecureTirionLaunchPrerequisites();
    expect(status.ready).toBe(false);
    expect(status.blockers).toHaveLength(5);
    expect(status.blockers.join(' ')).toMatch(/credentials.*egress.*broker.*billing.*authorization/i);
    expect(Object.isFrozen(status)).toBe(true);
    expect(Object.isFrozen(status.blockers)).toBe(true);
    expect(getSecureTirionLaunchPrerequisites()).toEqual(status);
  });
  it('fails closed without invoking a runtime or making a provider request', async () => {
    await expect(launchTirionSecurely()).rejects.toThrow('Secure Tirion launch unavailable');
  });
});

describe('Tirion result validation', () => {
  it('accepts only a successful process and documented success result', () => {
    expect(() => validateTirionResult('{"exit_code":0,"exit_classification":"success"}', 0)).not.toThrow();
  });
  it.each(['permission_fail', 'cancelled', 'budget_cap', 'failure', 'incomplete', 'connection_lost', 'structured_output_invalid'])('rejects %s', (classification) => {
    expect(() => validateTirionResult(JSON.stringify({ exit_code: 1, exit_classification: classification }), 1)).toThrow();
  });
  it('does not echo untrusted malformed result fields in schema errors', () => {
    expect(() => validateTirionResult('{"exit_code":"private-result-data","exit_classification":"other"}', 0)).toThrow('Invalid Tirion result');
    try { validateTirionResult('{"exit_code":"private-result-data","exit_classification":"other"}', 0); }
    catch (error) { expect(String(error)).not.toContain('private-result-data'); }
  });
  it('rejects malformed, missing, oversized or inconsistent results', () => {
    for (const [stdout, code] of [['{', 0], ['{}', 0], ['x'.repeat(1_000_001), 0], ['{"exit_code":0,"exit_classification":"success"}', 1]] as const) expect(() => validateTirionResult(stdout, code)).toThrow();
  });
});

describe('diff precheck', () => {
  it('allows an ordinary change to the exact permitted source path', () => {
    expect(() => checkDiff('src/status.ts', ['src/status.ts'], '--- a/src/status.ts\n+++ b/src/status.ts\n-old\n+new\n')).not.toThrow();
  });
  it.each([
    [['test/handover.test.ts'], '+disable test'],
    [['src/status.ts', 'test/handover.test.ts'], '+change'],
    [['src/status.ts'], '+// NOSONAR'],
    [['src/status.ts'], '+const apiKey = "abcdef123456"'],
    [['src/status.ts'], 'GIT binary patch'],
  ])('rejects unauthorized or unsafe changes', (paths, diff) => {
    expect(() => checkDiff('src/status.ts', paths, diff)).toThrow();
  });
});
