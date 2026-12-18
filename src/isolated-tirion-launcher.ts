import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { checkDiff, validateTirionResult } from './engineer.js';
import { startChatGPTOAuthBroker } from './chatgpt-oauth-broker.js';
import type { FreeLLMAPIAdapter } from './freellmapi-adapter.js';
import { startFreeLLMAPIBroker } from './freellmapi-broker.js';
import { startLocalOllamaBroker } from './local-ollama-broker.js';
import type { LocalOllamaRelay } from './local-ollama-relay.js';
import type { SecureEngineerLauncher } from './repair-orchestrator.js';
import type { RepairTask } from './workflow.js';

const BRIDGE_PORT = 43921;
const PLACEHOLDER_KEY = 'nightshield-placeholder';
const MAX_STDOUT_BYTES = 1_000_000;

function buildIsolatedTirionSettings(model: string, port: number): string {
  return [
    '[provider_profiles.openai_compatible]',
    `base_url = "http://127.0.0.1:${port}/v1"`,
    '[provider_profiles.openai_compatible.authentication.primary]',
    'source = "environment"',
    'name = "NIGHTSHIELD_PLACEHOLDER_KEY"',
    '[model_profiles.nightshield]',
    'provider_profile = "openai_compatible"',
    `base_model = "${model}"`,
    '[roles]',
    'build = "nightshield"',
    'ask = "nightshield"',
    'utility = "nightshield"',
    '[subagents]',
    'enabled = false',
    '[routing]',
    'enabled = false',
    '[permissions]',
    'allow = ["Read(*)", "Search(*)", "Graph(*)", "Edit(*)"]',
    'deny = ["Bash(*)", "NetCommand(*)", "WebFetch(*)", "WebSearch(*)", "Net(*)", "MCP(*)", "Browser(*)", "Computer(*)", "Publish(*)", "Agent(*)"]',
    '',
  ].join('\n');
}

export type IsolatedTransport = (options: {
  unit: string;
  argv: readonly string[];
  timeoutMs: number;
  signal?: AbortSignal;
}) => Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string }>;

export interface IsolatedTirionLauncherOptions {
  /** Must be explicitly true only after owner approval for live inference. */
  authorizedForLiveInference: boolean;
  /** Primary zero-cost local provider relay. */
  ollamaRelay?: LocalOllamaRelay;
  /** Authenticated ChatGPT openai_codex OAuth broker config (credentials stay on host). */
  chatgptOAuth?: {
    fenceDirectory: string;
    maxRequests: number;
    model?: string;
  };
  /** Optional FreeLLMAPI adapter (preserved for optional use only). */
  adapter?: FreeLLMAPIAdapter;
  tirionBinary?: string;
  nodeBinary?: string;
  timeoutSeconds?: number;
  maxModelRequests?: number;
  signal?: AbortSignal;
  transport?: IsolatedTransport;
  onResult?: (summary: { exitClassification: string; modelSteps: unknown; tools: unknown; finalText: unknown }) => void;
}

function buildIsolatedOllamaSettings(port: number): string {
  return [
    '[provider_profiles.ollama]',
    `base_url = "http://127.0.0.1:${port}"`,
    '[model_profiles.nightshield]',
    'provider_profile = "ollama"',
    'base_model = "qwen2.5-coder:7b-instruct-q4_K_M"',
    '[roles]',
    'build = "nightshield"',
    'ask = "nightshield"',
    'utility = "nightshield"',
    '[subagents]',
    'enabled = false',
    '[routing]',
    'enabled = false',
    '[permissions]',
    'allow = ["Read(*)", "Search(*)", "Graph(*)", "Edit(*)"]',
    'deny = ["Bash(*)", "NetCommand(*)", "WebFetch(*)", "WebSearch(*)", "Net(*)", "MCP(*)", "Browser(*)", "Computer(*)", "Publish(*)", "Agent(*)"]',
    '',
  ].join('\n');
}

const IN_SANDBOX_SHIM = `
const fs = require('node:fs');
const http = require('node:http');
const { spawn } = require('node:child_process');
const [,, socketPath, portStr, settingsFile, tirionBin, ...tirionArgs] = process.argv;
const port = Number(portStr);
const thome = '/tmp/tirion-home';
const truntime = '/tmp/runtime';
fs.mkdirSync(thome + '/config', { recursive: true, mode: 0o700 });
fs.mkdirSync(truntime, { recursive: true, mode: 0o700 });
fs.copyFileSync(settingsFile, thome + '/config/user-settings.toml');
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const up = http.request({
      socketPath,
      method: req.method,
      path: req.url,
      headers: { host: 'localhost', 'content-type': 'application/json', 'content-length': String(body.length) },
    }, reply => {
      res.writeHead(reply.statusCode || 502, reply.headers);
      reply.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    up.end(body);
  });
});
server.listen(port, '127.0.0.1', () => {
  const child = spawn(tirionBin, tirionArgs, {
    cwd: '/work',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      PATH: '/usr/bin:/bin',
      HOME: thome,
      TIRION_HOME: thome,
      XDG_RUNTIME_DIR: truntime,
      USER: 'nightshield',
      NIGHTSHIELD_PLACEHOLDER_KEY: '${PLACEHOLDER_KEY}',
      TIRION_SUBAGENTS_ENABLED: 'false',
      TIRION_ROUTING_ENABLED: 'false',
      LANG: 'C.UTF-8',
    },
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', c => { out += c; });
  child.on('close', code => {
    server.closeAllConnections();
    server.close(() => {
      process.stdout.write(out);
      process.exitCode = code ?? 1;
    });
  });
});
`;

function validateAbsoluteBinary(path: string, label: string): string {
  if (!isAbsolute(path) || resolve(path) !== path || path.includes('\0')) {
    throw new Error(`Invalid ${label} path`);
  }
  return path;
}

function buildPlainTaskPrompt(task: Readonly<RepairTask>): string {
  return [
    `Inspect and fix the authorized Sonar issue(s) [${task.issueKeys.join(', ')}] in ${task.path} at commit ${task.baseCommit}.`,
    `Use your file-reading tool to read ${task.path} and your file-editing tool to write the fix directly to ${task.path} on disk.`,
    'Do not run shell commands or tests; verification runs separately. Edit only that file and do not add suppressions or secrets.',
  ].join(' ');
}

function defaultSystemdTransport(options: {
  unit: string;
  argv: readonly string[];
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const uid = process.getuid?.();
    if (uid === undefined) {
      rejectRun(new Error('User identity unavailable'));
      return;
    }
    const runtime = `/run/user/${uid}`;
    const env = { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` };
    const child = spawn('/usr/bin/systemd-run', [...options.argv], {
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
    });

    let stdout = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const stopUnit = () => {
      try {
        spawn('/usr/bin/systemctl', ['--user', 'stop', options.unit], { shell: false, stdio: 'ignore', env });
      } catch { /* best-effort unit stop */ }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stopUnit();
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, options.timeoutMs);

    const onAbort = () => {
      aborted = true;
      stopUnit();
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length + chunk.length > MAX_STDOUT_BYTES) {
        stopUnit();
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (options.signal) options.signal.removeEventListener('abort', onAbort);
          rejectRun(new Error('Tirion output exceeded limit'));
        }
        return;
      }
      stdout += chunk;
    });

    child.once('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
      rejectRun(err);
    });

    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
      if (aborted) return rejectRun(new Error('Isolated Tirion worker aborted'));
      if (timedOut) return rejectRun(new Error('Isolated Tirion worker timed out'));
      resolveRun({ code, signal, stdout });
    });
  });
}

/**
 * Isolated Tirion launcher using:
 * - Host-side FreeLLMAPIBroker over a 0700 Unix domain socket (credentials never enter worker)
 * - systemd-run --user with PrivateNetwork=yes, PrivateUsers=yes, Delegate=yes, KillMode=control-group
 * - Bubblewrap (--unshare-all --unshare-user --disable-userns --die-with-parent --clearenv)
 *
 * Fails closed unless authorizedForLiveInference === true.
 */
export function createIsolatedTirionLauncher(options: IsolatedTirionLauncherOptions): SecureEngineerLauncher {
  if (options.authorizedForLiveInference !== true) {
    throw new Error('Live Tirion inference is not authorized; fail-closed');
  }
  if (!options.ollamaRelay && !options.chatgptOAuth && !options.adapter) {
    throw new Error('Either ollamaRelay, chatgptOAuth, or optional FreeLLMAPI adapter is required');
  }
  const useOAuth = Boolean(options.chatgptOAuth);
  const useOllama = !useOAuth && Boolean(options.ollamaRelay);
  const defaultTirion = join(process.env.HOME ?? '/usr/local', '.local', 'bin', 'tirion');
  const tirionBinary = validateAbsoluteBinary(options.tirionBinary ?? defaultTirion, 'tirion');
  const nodeBinary = validateAbsoluteBinary(options.nodeBinary ?? process.execPath, 'node');
  const timeoutSeconds = options.timeoutSeconds ?? 120;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 600) {
    throw new Error('Invalid worker timeoutSeconds');
  }
  const maxModelRequests = options.maxModelRequests ?? 8;
  if (!Number.isInteger(maxModelRequests) || maxModelRequests < 1 || maxModelRequests > 50) {
    throw new Error('Invalid maxModelRequests');
  }
  const transport = options.transport ?? defaultSystemdTransport;

  return {
    async launch({ task, worktree }) {
      options.signal?.throwIfAborted();
      const absWorktree = validateAbsoluteBinary(worktree, 'worktree');
      const socketDir = mkdtempSync(join(tmpdir(), 'ns-tirion-sock-'));
      chmodSync(socketDir, 0o700);
      const tirionHome = join(socketDir, 'tirion-home');
      const tirionConfigDir = join(tirionHome, 'config');
      execFileSync('/bin/mkdir', ['-p', '-m', '0700', tirionConfigDir]);
      writeFileSync(
        join(tirionConfigDir, 'user-settings.toml'),
        useOllama
          ? buildIsolatedOllamaSettings(BRIDGE_PORT)
          : buildIsolatedTirionSettings(
              useOAuth ? (options.chatgptOAuth!.model ?? 'gpt-5.6-luna') : options.adapter!.model,
              BRIDGE_PORT
            ),
        { mode: 0o600 }
      );
      const shimPath = join(socketDir, 'shim.cjs');
      writeFileSync(shimPath, IN_SANDBOX_SHIM, { mode: 0o600 });

      const unitHash = createHash('sha256')
        .update(JSON.stringify([task.projectKey, task.baseCommit, task.path, Date.now(), randomUUID()]))
        .digest('hex')
        .slice(0, 24);
      const unit = `nightshield-tirion-${unitHash}.service`;

      const socketFile = join(socketDir, useOAuth ? 'oauth.sock' : useOllama ? 'ollama.sock' : 'freellmapi.sock');
      const broker = useOAuth
        ? await startChatGPTOAuthBroker({
            socketPath: socketFile,
            fenceDirectory: options.chatgptOAuth!.fenceDirectory,
            maxRequests: options.chatgptOAuth!.maxRequests,
            model: options.chatgptOAuth!.model ?? 'gpt-5.6-luna',
          })
        : useOllama
          ? await startLocalOllamaBroker(socketFile, options.ollamaRelay!)
          : await startFreeLLMAPIBroker(socketFile, options.adapter!);
      try {
        const prompt = buildPlainTaskPrompt(task);
        const providerProfile = useOllama ? 'ollama' : 'openai_compatible';
        const baseModel = useOAuth
          ? (options.chatgptOAuth!.model ?? 'gpt-5.6-luna')
          : useOllama
            ? 'qwen2.5-coder:7b-instruct-q4_K_M'
            : options.adapter!.model;
        const argv = [
          '--user', '--wait', '--pipe', `--unit=${unit}`,
          '--property=Delegate=yes',
          '--property=KillMode=control-group',
          '--property=ExitType=main',
          '--property=PrivateNetwork=yes',
          '--property=PrivateUsers=yes',
          `--property=RuntimeMaxSec=${timeoutSeconds + 15}`,
          '--property=TimeoutStopSec=2',
          '--property=SendSIGKILL=yes',
          '/usr/bin/bwrap',
          '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent',
          '--ro-bind', '/usr', '/usr',
          '--ro-bind', '/lib', '/lib',
          '--ro-bind', '/lib64', '/lib64',
          '--ro-bind', '/etc/passwd', '/etc/passwd',
          '--ro-bind', '/etc/group', '/etc/group',
          '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home',
          '--dir', `/home/${process.env.USER ?? 'mrush'}`,
          '--clearenv',
          '--bind', absWorktree, '/work',
          '--bind', socketDir, '/run/nightshield',
          '--ro-bind', tirionBinary, '/opt/nightshield/tirion',
          '--ro-bind', nodeBinary, '/opt/nightshield/node',
          '--ro-bind', dirname(tirionBinary), dirname(tirionBinary),
          '--',
          '/opt/nightshield/node', '/run/nightshield/shim.cjs',
          useOAuth ? '/run/nightshield/oauth.sock' : useOllama ? '/run/nightshield/ollama.sock' : '/run/nightshield/freellmapi.sock',
          String(BRIDGE_PORT), '/run/nightshield/tirion-home/config/user-settings.toml', '/opt/nightshield/tirion',
          '--cd', '/work',
          '--mode', 'build',
          '--build-provider-profile', providerProfile,
          '--build-base-model', baseModel,
          '--no-subagents',
          '--max-model-requests', String(maxModelRequests),
          '--shell-sandbox', 'required',
          '--prompt-permission-mode', 'fail-on-ask',
          '--format', 'result-json',
          '--ephemeral',
          '--timeout', String(timeoutSeconds),
          '--prompt', prompt,
        ];

        const result = await transport({
          unit,
          argv,
          timeoutMs: (timeoutSeconds + 20) * 1000,
          signal: options.signal,
        });

        validateTirionResult(result.stdout, result.code);
        if (options.onResult) {
          const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
          options.onResult({
            exitClassification: String(parsed.exit_classification ?? ''),
            modelSteps: parsed.model_steps,
            tools: parsed.tools,
            finalText: parsed.final_text,
          });
        }

        const statusOutput = execFileSync('/usr/bin/git', ['status', '--porcelain', '-z'], { cwd: absWorktree, encoding: 'utf8' });
        const changedPaths = statusOutput
          .split('\0')
          .filter(Boolean)
          .map(entry => entry.slice(3));
        const diff = execFileSync('/usr/bin/git', ['diff', '--', task.path], { cwd: absWorktree, encoding: 'utf8' });
        checkDiff(task.path, changedPaths, diff);
      } finally {
        await broker.close();
        rmSync(socketDir, { recursive: true, force: true });
      }
    },
  };
}
