// Opt-in diagnostic only. A loopback check is not an OS-enforced egress boundary:
// run only inside a separately verified network namespace with no external network.
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { spawn } from 'node:child_process';

if (process.env.TIRION_OLLAMA_WIRE_TEST !== '1') throw new Error('Explicit opt-in required');
const interfaces = networkInterfaces();
const procNet = process.platform === 'linux' ? await readFile('/proc/net/dev', 'utf8') : '';
const procInterfaces = procNet.split('\n').filter(line => line.includes(':')).map(line => line.split(':', 1)[0].trim());
if (process.platform !== 'linux' || !interfaces.lo?.length || Object.keys(interfaces).some(name => name !== 'lo') ||
    interfaces.lo.some(address => !address.internal) || procInterfaces.length !== 1 || procInterfaces[0] !== 'lo') {
  throw new Error('Loopback-only network namespace required');
}
const binary = process.env.TIRION_TEST_BINARY;
if (!binary || !isAbsolute(binary)) throw new Error('Absolute TIRION_TEST_BINARY required');
const tempParent = process.env.TIRION_TEST_TMPDIR ?? tmpdir();
if (!isAbsolute(tempParent)) throw new Error('Absolute temporary parent required');
const root = await mkdtemp(join(tempParent, 'tirion-ollama-wire-'));
const home = join(root, 'home');
const workspace = join(root, 'workspace');
const marker = 'MOCK_OLLAMA_SYNTHETIC_OK';
const model = 'mock:latest';
const keys = new Set(['model', 'messages', 'stream', 'format', 'options', 'keep_alive', 'tools', 'think', 'truncate', 'shift', 'name', 'verbose']);
const requests = [];
let server;

try {
  await mkdir(join(home, 'config'), { recursive: true, mode: 0o700 });
  await mkdir(workspace, { mode: 0o700 });
  server = createServer((req, res) => {
    if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
      res.writeHead(403).end(); return;
    }
    const path = req.url?.split('?', 1)[0];
    if (!((req.method === 'GET' && path === '/api/tags') ||
      (req.method === 'POST' && (path === '/api/show' || path === '/api/chat')))) {
      res.writeHead(404).end(); return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 1024 * 1024) { req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('error', () => {});
    req.on('end', () => {
      let body = {};
      try {
        if (size) body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
      } catch { res.writeHead(400).end(); return; }
      // An allowlist avoids reflecting attacker-controlled key names or any values.
      if (requests.length >= 100) { res.writeHead(429).end(); return; }
      requests.push({ method: req.method, path, bodyKeys: Object.keys(body).filter(key => keys.has(key)).sort((a, b) => a.localeCompare(b)) });
      if (path === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: model, model, modified_at: '2024-01-01T00:00:00Z', size: 1, digest: 'mock', details: { format: 'gguf', family: 'llama', families: ['llama'], parameter_size: '1B', quantization_level: 'Q4_0' } }] }));
      } else if (path === '/api/show') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ modelfile: '', parameters: '', template: '', details: { format: 'gguf', family: 'llama', families: ['llama'], parameter_size: '1B', quantization_level: 'Q4_0' }, model_info: { 'general.architecture': 'llama', 'llama.context_length': 131072 }, capabilities: ['completion', 'tools'] }));
      } else {
        const response = { model, created_at: '2024-01-01T00:00:00Z', message: { role: 'assistant', content: marker }, done: true, done_reason: 'stop', total_duration: 1, load_duration: 1, prompt_eval_count: 1, prompt_eval_duration: 1, eval_count: 1, eval_duration: 1 };
        const streaming = body.stream !== false;
        res.writeHead(200, { 'content-type': streaming ? 'application/x-ndjson' : 'application/json' });
        res.end(JSON.stringify(response) + (streaming ? '\n' : ''));
      }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw new Error('Non-loopback listener rejected');
  await writeFile(join(home, 'config', 'user-settings.toml'), `[provider_profiles.ollama]\nbase_url = "http://127.0.0.1:${address.port}"\n[model_profiles.mock]\nprovider_profile = "ollama"\nbase_model = "${model}"\n[roles]\nbuild = "mock"\nask = "mock"\nutility = "mock"\n[subagents]\nenabled = false\n[routing]\nenabled = false\n[permissions]\ndeny = ["Bash(*)", "NetCommand(*)", "Read(*)", "Search(*)", "Edit(*)", "Graph(*)", "WebFetch(*)", "WebSearch(*)", "Net(*)", "MCP(*)", "Resource(*)", "Browser(*)", "Computer(*)", "InstructionScope(*)", "Memory(*)", "Publish(*)", "Agent(*)"]\n`);
  const env = { HOME: home, TIRION_HOME: home, TIRION_OFFLINE: '1', TIRION_SUBAGENTS_ENABLED: 'false', TIRION_ROUTING_ENABLED: 'false', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
  const result = await new Promise((resolve, reject) => {
    const child = spawn(binary, ['--prompt', 'Respond with the supplied mock response.', '--access', 'manual', '--prompt-permission-mode', 'fail-on-ask', '--deny-tool', '*', '--no-subagents', '--max-model-requests', '2', '--format', 'result-json', '--timeout', '15', '--ephemeral'], { cwd: workspace, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; let stdout = ''; let outputSize = 0; let timedOut = false; let overflow = false;
    const kill = () => { if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, 15_000);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
      outputSize += chunk.length;
      if (outputSize > 1024 * 1024) { overflow = true; output = ''; stdout = ''; kill(); return; }
      output += chunk.toString();
      if (stream === child.stdout) stdout += chunk.toString();
    });
    child.on('error', () => { clearTimeout(timer); reject(new Error('Could not start Tirion')); });
    child.on('close', (code, signal) => {
      clearTimeout(timer); kill();
      const classification = /"exit_classification"\s*:\s*"(success|permission_fail|cancelled|budget_cap|failure|incomplete|connection_lost|structured_output_invalid)"/.exec(output)?.[1];
      let resultKeys = [];
      let outcomeReason;
      try {
        const parsed = JSON.parse(stdout);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resultKeys = Object.keys(parsed).filter(key => /^[a-z_]{1,50}$/.test(key)).sort((a, b) => a.localeCompare(b));
          if (typeof parsed.outcome?.reason === 'string' && /^[a-z_]{1,80}$/.test(parsed.outcome.reason)) outcomeReason = parsed.outcome.reason;
        }
      } catch { /* no structured result */ }
      const diagnostics = [
        ['configuration', /(?:config|settings)[^\n]*(?:invalid|unknown|error|fail)/i],
        ['permission', /permission denied|not permitted|access denied/i],
        ['missing-file', /no such file or directory|not found/i],
        ['provider', /(?:provider|model)[^\n]*(?:missing|unknown|invalid|unavailable|error)/i],
        ['sandbox', /sandbox[^\n]*(?:denied|unavailable|failed|error)/i],
        ['unknown-option', /(?:unknown|unexpected|invalid|unrecognized)[^\n]*(?:argument|option|rule|field|key)/i],
      ].filter(([, pattern]) => pattern.test(output)).map(([label]) => label);
      const lines = output.split('\n');
      const line = !overflow && code !== 0 ? (lines.find(text => /(?:error|failed|unsupported|not found|cannot|unable)/i.test(text)) ?? lines.find(text => text.trim())) : undefined;
      const detail = line?.replace(/\x1b\[[0-9;]*m/g, '').replace(/\/(?:[^\s"']+)/g, '[path]').replace(/(["']).*?\1/g, '[quoted]').slice(0, 240);
      resolve({ code, signal, timedOut, overflow, mockResponse: !overflow && output.includes(marker), diagnostics, resultKeys, ...(outcomeReason ? { outcomeReason } : {}), ...(classification ? { classification } : {}), ...(detail ? { detail } : {}) });
    });
  });
  // Never emit child output, prompts, body contents, query strings, or headers.
  console.log(JSON.stringify({ ...result, requests }));
  if (result.code !== 0 || result.signal !== null || result.timedOut || result.overflow || !result.mockResponse ||
      !requests.some(request => request.method === 'POST' && request.path === '/api/chat')) process.exitCode = 1;
} finally {
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  await rm(root, { recursive: true, force: true });
}
