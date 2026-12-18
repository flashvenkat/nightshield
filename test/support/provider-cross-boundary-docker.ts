export async function runCrossBoundaryContainer(options: {
  invoke: (args: readonly string[], input?: Uint8Array) => Promise<string>;
  name: string;
  image: string;
  socket: string;
  uid: number;
  gid: number;
  bridge: Uint8Array;
  client: Uint8Array;
}): Promise<string> {
  const { invoke, name, image, socket, uid, gid, bridge, client } = options;
  if (!Number.isSafeInteger(uid) || uid <= 0 || !Number.isSafeInteger(gid) || gid <= 0) {
    throw new Error('Container uid and gid must be non-root numeric IDs');
  }
  // Docker's --mount syntax cannot represent a comma in a source path safely.
  if (socket.includes(',')) throw new Error('Socket path cannot contain a comma');

  let failed = false;
  let failure: unknown;
  try {
    await invoke(['create', '--name', name, '--pull', 'never', '--network', 'none',
      '--user', `${uid}:${gid}`, '--read-only', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges', '--pids-limit', '64', '--memory', '256m',
      '--memory-swap', '256m', '--cpus', '1', '--log-driver', 'none',
      '--mount', `type=bind,src=${socket},dst=/relay.sock,readonly`,
      '--tmpfs', `/work:rw,noexec,nosuid,nodev,size=16m,uid=${uid},gid=${gid},mode=700`,
      '--entrypoint', '/bin/sleep', image, '120']);
    await invoke(['start', name]);
    await invoke(['exec', '-i', name, 'sh', '-c', 'cat > /work/provider-bridge.ts'], bridge);
    await invoke(['exec', '-i', name, 'sh', '-c', 'cat > /work/client.mjs'], client);
    return await invoke(['exec', name, 'node', '--experimental-strip-types', '/work/client.mjs']);
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    try {
      // A create timeout is ambiguous: the daemon may have created the named
      // container, or may still create it after this removal attempt. The caller
      // must reconcile that name with the daemon if a timeout occurs.
      await invoke(['rm', '--force', name]);
    } catch (cleanupError) {
      if (failed) throw new AggregateError([failure, cleanupError], 'Container operation and cleanup both failed');
      throw cleanupError;
    }
  }
}
