import { createHash } from 'node:crypto';
import { DockerTestRunner, type DockerTransport } from './docker-test-runner.js';
import { verifyOfflineDependencies, type OfflineDependencyArtifact } from './offline-dependencies.js';
import { loadNpmCache } from './npm-cache.js';
import type { IsolatedTestRunner } from './verification.js';

/**
 * Bind a verifier-supplied snapshot to dependencies from an independently
 * authorized baseline lockfile. This is a trusted verifier boundary: calling
 * run directly with an arbitrary snapshot does not authorize that snapshot.
 */
export function createOfflineRunnerFromCache(options: {
  image: string;
  lockfile: string;
  expectedLockfileSha256: string;
  cachePath: string;
  fenceDirectory: string;
  transport?: DockerTransport;
}): IsolatedTestRunner {
  if (!/^[a-f0-9]{64}$/.test(options.expectedLockfileSha256) ||
      createHash('sha256').update(options.lockfile, 'utf8').digest('hex') !== options.expectedLockfileSha256) {
    throw new Error('Authorized baseline lockfile required');
  }
  const artifacts = loadNpmCache(options.lockfile, options.cachePath, { maxTotalBytes: 32 * 1024 * 1024 }).artifacts();
  return createOfflineRunner({ ...options, artifacts });
}

export function createOfflineRunner(options: {
  image: string;
  lockfile: string;
  expectedLockfileSha256: string;
  artifacts: readonly OfflineDependencyArtifact[];
  fenceDirectory: string;
  transport?: DockerTransport;
}): IsolatedTestRunner {
  if (!/^[a-f0-9]{64}$/.test(options.expectedLockfileSha256) ||
      createHash('sha256').update(options.lockfile, 'utf8').digest('hex') !== options.expectedLockfileSha256) {
    throw new Error('Authorized baseline lockfile required');
  }
  const verified = verifyOfflineDependencies(options.lockfile, options.artifacts);
  const expectedLockfileSha256 = options.expectedLockfileSha256;
  const image = options.image;
  const fenceDirectory = options.fenceDirectory;
  const transport = options.transport;
  return {
    async run(request) {
      return new DockerTestRunner(image, transport, {
        expectedSnapshotDigest: request.snapshot.digest,
        expectedLockfileSha256,
        artifacts: verified.artifacts(),
        fenceDirectory,
      }).run(request);
    },
  };
}
