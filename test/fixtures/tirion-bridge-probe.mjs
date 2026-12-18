// Disposable network-none probe; the only key and provider response are synthetic.
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startProviderBridge, PROVIDER_BRIDGE_PLACEHOLDER } from './bridge.mjs';
import { startProviderIpc } from './ipc.mjs';

if (process.env.TIRION_WIRE_CONTAINER !== '1' || process.platform !== 'linux' ||
    (await readdir('/sys/class/net')).some(name => name !== 'lo')) throw new Error('Loopback-only namespace required');
const root = await mkdtemp('/work/tirion-bridge-');
const home = join(root, 'home');
const workspace = join(root, 'workspace');
const port = 43921;
let ipc;
let bridge;
let observed;
try {
  await mkdir(join(home, 'config'), { recursive: true });
  await mkdir(workspace);
  const relay = { async relay(method, path, body) {
    const data = JSON.parse(Buffer.from(body).toString('utf8'));
    observed = { method, path, keys: Object.keys(data).sort((a, b) => a.localeCompare(b)) };
    return { status: 200, contentType: 'text/event-stream', body: Buffer.from('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP","index":0}]}\n\n') };
  } };
  ipc = await startProviderIpc(relay, join(root, 'relay.sock'));
  bridge = await startProviderBridge(join(root, 'relay.sock'), port);
  await writeFile(join(home, 'config', 'user-settings.toml'), `[provider_profiles.google]\nbase_url = "http://127.0.0.1:${port}/v1beta"\n[provider_profiles.google.authentication.primary]\nsource = "environment"\nname = "MOCK_GEMINI_KEY"\n[model_profiles.mock]\nprovider_profile = "google"\nbase_model = "gemini-3.8-flash"\n[roles]\nbuild = "mock"\nask = "mock"\nutility = "mock"\n[subagents]\nenabled = false\n[routing]\nenabled = false\n[permissions]\ndeny = ["WebFetch(*)", "WebSearch(*)", "Net(*)", "Bash(*)", "MCP(*)", "Browser(*)"]\n`);
  const env = { HOME: home, TIRION_HOME: home, TIRION_SUBAGENTS_ENABLED: 'false', TIRION_ROUTING_ENABLED: 'false', MOCK_GEMINI_KEY: PROVIDER_BRIDGE_PLACEHOLDER, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
  const status = await new Promise((resolve, reject) => {
    const child = spawn('/work/tirion', ['--prompt', 'Say OK.', '--access', 'manual', '--prompt-permission-mode', 'fail-on-ask', '--timeout', '15', '--ephemeral'], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let diagnostics = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
      diagnostics += chunk.toString();
      if (diagnostics.length > 2_000_000) child.kill('SIGKILL');
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 25000);
    child.on('error', () => { clearTimeout(timer); reject(new Error('Tirion start failed')); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, rejected: /(?:400|bad request)/i.test(diagnostics), owner: /another account owns/i.test(diagnostics) }); });
  });
  if (status.code !== 0 || !observed) {
    console.log(JSON.stringify({ status, relayReached: Boolean(observed) }));
    throw new Error('Tirion bridge probe failed');
  }
  console.log(JSON.stringify({ status: status.code, observed }));
} finally {
  await bridge?.close();
  await ipc?.close();
  await rm(root, { recursive: true, force: true });
}
