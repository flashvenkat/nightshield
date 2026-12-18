import { expect, it } from 'vitest';
import { MAX_OAUTH_REQUESTS_RUN, MAX_OLLAMA_REQUESTS_RUN, parseSixHourArgs } from '../src/nightshield-six-hour-cli.js';

it('fails closed without both --authorize-six-hour flag and NIGHTSHIELD_AUTHORIZE_SIX_HOUR=1', () => {
  expect(() => parseSixHourArgs(['--state-dir', '/tmp/s', '--repo', '/tmp/r'], {})).toThrow('fail-closed');
  expect(() => parseSixHourArgs(['--authorize-six-hour', '--state-dir', '/tmp/s', '--repo', '/tmp/r'], {})).toThrow('fail-closed');
  expect(() => parseSixHourArgs(['--state-dir', '/tmp/s', '--repo', '/tmp/r'], { NIGHTSHIELD_AUTHORIZE_SIX_HOUR: '1' })).toThrow('fail-closed');
});

it('parses valid six-hour arguments and enforces 40 OAuth / 80 Ollama run-wide budgets', () => {
  const cfg = parseSixHourArgs(
    ['--authorize-six-hour', '--state-dir', '/tmp/ns-state', '--repo', '/tmp/ns-repo', '--ollama-port', '11435', '--issues-file', '/tmp/issues.json'],
    { NIGHTSHIELD_AUTHORIZE_SIX_HOUR: '1' }
  );
  expect(cfg.authorized).toBe(true);
  expect(cfg.ollamaPort).toBe(11435);
  expect(cfg.oauthModel).toBe('gpt-5.6-luna');
  expect(cfg.projectKey).toBe('flashvenkat_nightshield-sandbox');
  expect(cfg.issuesFile).toBe('/tmp/issues.json');
  expect(MAX_OAUTH_REQUESTS_RUN).toBe(40);
  expect(MAX_OLLAMA_REQUESTS_RUN).toBe(80);
});
