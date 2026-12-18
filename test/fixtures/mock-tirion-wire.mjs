// Local-only diagnostic: never print request bodies, header values or child output.
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

if (process.env.TIRION_WIRE_TEST !== '1') throw new Error('Explicit opt-in required');
const isolatedNetwork = process.env.TIRION_WIRE_CONTAINER === '1';
if (isolatedNetwork && (process.platform !== 'linux' || (await readdir('/sys/class/net')).some(name => name !== 'lo'))) {
  throw new Error('Loopback-only network namespace required');
}
const binary = process.env.TIRION_TEST_BINARY;
if (!binary || !binary.startsWith('/')) throw new Error('Absolute TIRION_TEST_BINARY required');
const tempParent = process.env.TIRION_TEST_TMPDIR ?? tmpdir();
if (!tempParent.startsWith('/')) throw new Error('Absolute temporary parent required');
const root = await mkdtemp(join(tempParent, 'tirion-wire-'));
const home = join(root, 'home');
const workspace = join(root, 'workspace');
let request;
const server = createServer((req, res) => {
  if (req.socket.remoteAddress !== '127.0.0.1' && req.socket.remoteAddress !== '::ffff:127.0.0.1') {
    res.writeHead(403).end(); return;
  }
  let size = 0;
  const chunks = [];
  req.on('data', chunk => {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) { req.destroy(); return; }
    chunks.push(chunk);
  });
  req.on('end', () => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (!/^\/v1beta\/models\/gemini-3\.8-flash:(generateContent|streamGenerateContent)$/.test(url.pathname)) {
        res.writeHead(404).end(); return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const names = value => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.keys(value).filter(k => /^[A-Za-z_][A-Za-z0-9_]{0,80}$/.test(k)).sort((a, b) => a.localeCompare(b)) : [];
      request = { method: req.method, path: url.pathname, queryNames: [...url.searchParams.keys()].filter(k => /^[a-z_]+$/i.test(k)).sort((a, b) => a.localeCompare(b)),
        headerNames: Object.keys(req.headers).sort((a, b) => a.localeCompare(b)), bodyKeys: names(body),
        toolKeys: Array.isArray(body.tools) ? [...new Set(body.tools.flatMap(names))].sort((a, b) => a.localeCompare(b)) : [] };
      if (url.pathname.endsWith(':streamGenerateContent')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP","index":0}]}\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP","index":0}]}');
      }
    } catch { res.writeHead(400).end(); }
  });
});

function run(args, env, timeout = 25000) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let tooLarge = false;
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 2_000_000) { tooLarge = true; child.kill('SIGKILL'); } });
    child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 2_000_000) { tooLarge = true; child.kill('SIGKILL'); } });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('error', () => { clearTimeout(timer); reject(new Error('Could not start Tirion')); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout: tooLarge ? '' : stdout, stderr: tooLarge ? '' : stderr }); });
  });
}

try {
  await mkdir(join(home, 'config'), { recursive: true });
  await mkdir(workspace);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw new Error('Non-loopback listener rejected');
  const url = `http://127.0.0.1:${address.port}`;
  await writeFile(join(home, 'config', 'user-settings.toml'), `[provider_profiles.google]\nbase_url = "${url}/v1beta"\n[provider_profiles.google.authentication.primary]\nsource = "environment"\nname = "MOCK_GEMINI_KEY"\n[model_profiles.mock]\nprovider_profile = "google"\nbase_model = "gemini-3.8-flash"\n[roles]\nbuild = "mock"\nask = "mock"\nutility = "mock"\n[subagents]\nenabled = false\n[routing]\nenabled = false\n[permissions]\ndeny = ["WebFetch(*)", "WebSearch(*)", "Net(*)", "Bash(*)", "MCP(*)", "Browser(*)"]\n`);
  const env = { HOME: home, TIRION_HOME: home, ...(isolatedNetwork ? {} : { TIRION_OFFLINE: '1' }), TIRION_SUBAGENTS_ENABLED: 'false', TIRION_ROUTING_ENABLED: 'false', MOCK_GEMINI_KEY: 'dummy-local-only', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
  const validated = await run(['config', 'validate', '--strict'], env);
  if (validated.code !== 0) {
    const text = validated.stdout + validated.stderr;
    const reasons = [
      ['untrusted_ancestor_owner', /another account owns/i],
      ['unknown_setting', /unknown (?:setting|field|key)/i],
      ['invalid_rule', /(?:invalid|unknown|unrecognized)[^\n]*rule/i],
      ['configuration_error', /(?:config|settings)[^\n]*(?:fail|error|invalid)/i],
    ].filter(([, pattern]) => pattern.test(text)).map(([label]) => label);
    console.log(JSON.stringify({ stage: 'config-validation', diagnostics: reasons }));
    throw new Error('Temporary settings rejected');
  }
  const result = await run(['--prompt', 'Say OK.', '--access', 'manual', '--prompt-permission-mode', 'fail-on-ask', '--timeout', '15', '--ephemeral'], env);
  // Never print child stdout/stderr, prompts, bodies, credential, or header values.
  const text = result.stdout + result.stderr;
  const diagnostics = [
    ['workspace_not_found', /workspace[^\n]*(not found|does not exist)/i],
    ['workspace_directory', /workspace[^\n]*directory/i],
    ['file_not_found', /no such file or directory/i],
    ['permission_denied', /permission denied/i],
    ['sandbox_denied', /sandbox[^\n]*(denied|unavailable|failed)/i],
    ['no_active_model', /no[^\n]*(model|provider)/i],
    ['session_store', /(session|database|sqlite)[^\n]*(error|fail)/i],
    ['untrusted_ancestor_owner', /another account owns[^\n]*which holds/i],
  ].filter(([, pattern]) => pattern.test(text)).map(([label]) => label);
  const failure = !request ? text.split('\n').find(line => /(?:error|failed|refused|unavailable)/i.test(line)) : undefined;
  const sanitizedFailure = failure?.replace(/dummy-local-only/g, '[dummy]').replace(/\/(?:[^\s"']+)/g, '[path]').replace(/(["']).*?\1/g, '[quoted]').slice(0, 300);
  console.log(JSON.stringify({ code: result.code, signal: result.signal, diagnostics, ...(sanitizedFailure ? { failure: sanitizedFailure } : {}), request: request ?? null }));
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
