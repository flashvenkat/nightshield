"""Disposable metadata-only probe. Run only inside the specified isolated namespace."""
import fcntl
import json
import os
import socket
import struct
import subprocess
import tempfile
import time
import urllib.error
import urllib.request


def interfaces():
    with open('/proc/net/dev', encoding='ascii') as source:
        return [line.split(':', 1)[0].strip() for line in source if ':' in line]


def loopback_up():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        result = fcntl.ioctl(probe.fileno(), 0x8913, struct.pack('256s', b'lo'))
        return bool(struct.unpack('16sH', result[:18])[1] & 1)


if interfaces() != ['lo']:
    raise RuntimeError('Private loopback-only network namespace required')
if not loopback_up():
    raise RuntimeError('Loopback-only network unavailable')
with open('/proc/self/status', encoding='ascii') as source:
    status = dict(line.split(':', 1) for line in source if ':' in line)
if int(status['CapEff'].strip(), 16) or int(status['CapPrm'].strip(), 16):
    raise RuntimeError('Unexpected process capabilities')

os.mkdir('/tmp/home', 0o700)
model_store = '/models' if os.environ.get('NIGHTSHIELD_COPIED_MODELS') == '1' else '/tmp/models'
if model_store == '/tmp/models':
    os.mkdir(model_store, 0o700)
else:
    with open('/proc/mounts', encoding='ascii') as mounts:
        entries = [line.split() for line in mounts]
    for path in ('/models/manifests', '/models/blobs'):
        model_mounts = [entry for entry in entries if entry[1] == path]
        if len(model_mounts) != 1 or 'ro' not in model_mounts[0][3].split(','):
            raise RuntimeError('Copied model manifests and blobs must be read-only mounts')
env = {
    'HOME': '/tmp/home', 'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8',
    'OLLAMA_MODELS': model_store, 'OLLAMA_HOST': '127.0.0.1:11434',
    'OLLAMA_NO_CLOUD': '1', 'OLLAMA_NOPRUNE': '1',
}
diagnostics = tempfile.TemporaryFile(dir='/tmp')
server = subprocess.Popen(
    ['/usr/bin/setpriv', '--no-new-privs', '--', '/opt/ollama/bin/ollama', 'serve'],
    env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=diagnostics,
)
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def metadata(path):
    with opener.open('http://127.0.0.1:11434' + path, timeout=1) as response:
        if response.status != 200:
            raise RuntimeError('Unexpected metadata status')
        data = response.read(131073)
        if len(data) > 131072:
            raise RuntimeError('Metadata response too large')
        return json.loads(data)


try:
    deadline = time.monotonic() + 15
    version = None
    while time.monotonic() < deadline:
        if server.poll() is not None:
            diagnostics.seek(0)
            detail = diagnostics.read(65536).lower()
            category = ('privilege setup' if b'setpriv:' in detail else
                        'missing library' if b'error while loading shared libraries' in detail else
                        'permission denied' if b'permission denied' in detail else 'unclassified')
            raise RuntimeError(f'Native server exited before readiness: code={server.returncode}, category={category}')
        try:
            version = metadata('/api/version')
            break
        except (OSError, urllib.error.URLError):
            time.sleep(0.1)
    if not isinstance(version, dict) or version.get('version') != '0.40.24':
        raise RuntimeError('Native server version unavailable')
    try:
        tags = metadata('/api/tags')
    except urllib.error.HTTPError as error:
        detail = error.read(4096).decode('utf-8', errors='replace')
        raise RuntimeError(f'Model listing failed: HTTP {error.code}: {detail}') from error
    if not isinstance(tags, dict) or 'models' not in tags:
        raise RuntimeError('Invalid model list')
    models = tags['models'] or []
    if model_store == '/tmp/models':
        if models:
            raise RuntimeError('Model store was not empty')
    elif (not isinstance(models, list) or len(models) != 1 or
          models[0].get('name') != 'qwen2.5-coder:7b-instruct-q4_K_M'):
        raise RuntimeError('Expected copied model not found')
    if interfaces() != ['lo']:
        raise RuntimeError('Unexpected network interface')
finally:
    if server.poll() is None:
        server.terminate()
        try:
            server.wait(timeout=3)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=3)
    diagnostics.close()
print(json.dumps({'version': version['version'], 'interfaces': ['lo'], 'models': len(models), 'copied_store': model_store == '/models', 'server_exit': server.returncode}))
