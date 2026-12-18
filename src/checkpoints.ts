import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentWorkflowCheckpoint, AgentWorkflowRunnerOptions } from '@future-agi/omega-core';

/** Identifies one native snapshot, not a claim that its external effects were committed. */
export interface CheckpointId {
  workflowId: string;
  workflowRunId: string;
  checkpointId: string;
}

type Context = Parameters<NonNullable<AgentWorkflowRunnerOptions['onCheckpoint']>>[1];
const format = 'nightshield.omega-checkpoint.v1';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function validateId(id: CheckpointId): void {
  if (!record(id) || !nonempty(id.workflowId) || !nonempty(id.workflowRunId) || !nonempty(id.checkpointId)) throw new Error('Invalid checkpoint identifier');
}

function validateCheckpoint(value: unknown): asserts value is AgentWorkflowCheckpoint {
  if (!record(value) || !nonempty(value.id) || !['after_superstep', 'waiting', 'failed', 'finished'].includes(value.phase as string) ||
      !Number.isSafeInteger(value.superstep) || (value.superstep as number) < -1 || !nonempty(value.createdAt) || !record(value.state) ||
      !['completedNodeIds', 'scheduledNodeIds', 'matchedEdgeIds', 'nextNodeIds'].every(key => Array.isArray(value[key]) && (value[key] as unknown[]).every(item => typeof item === 'string'))) {
    throw new Error('Invalid checkpoint data');
  }
}

/** Local snapshots in an existing private directory. Single writer per identifier is required. */
export class LocalCheckpointStore {
  constructor(private readonly directory: string) {}

  private path(id: CheckpointId): string {
    validateId(id);
    return join(this.directory, `${hash(JSON.stringify([format, id.workflowId, id.workflowRunId, id.checkpointId]))}.json`);
  }

  async save(id: CheckpointId, checkpoint: AgentWorkflowCheckpoint): Promise<void> {
    const destination = this.path(id);
    validateCheckpoint(checkpoint);
    if (checkpoint.id !== id.checkpointId) throw new Error('Checkpoint identifier mismatch');
    // Persist Omega's JSON representation; unsupported JSON values are not preserved.
    const payload = JSON.stringify({ format, id, checkpoint });
    const parsed: unknown = JSON.parse(payload);
    if (!record(parsed)) throw new Error('Invalid checkpoint data');
    validateCheckpoint(parsed.checkpoint);
    const contents = JSON.stringify({ payload, sha256: hash(payload) });
    const temporary = join(this.directory, `.checkpoint-${randomUUID()}.tmp`);
    let file: Awaited<ReturnType<typeof open>> | undefined;
    let created = false;
    try {
      file = await open(temporary, 'wx', 0o600);
      created = true;
      await file.writeFile(contents, 'utf8');
      await file.sync();
      await file.close();
      file = undefined;
      await rename(temporary, destination);
      created = false;
      const dir = await open(this.directory, 'r');
      try { await dir.sync(); } finally { await dir.close(); }
    } finally {
      if (file) await file.close();
      if (created) await unlink(temporary).catch(() => {});
    }
  }

  /** Missing files return undefined; malformed, damaged or incompatible files throw. */
  async load(id: CheckpointId): Promise<AgentWorkflowCheckpoint | undefined> {
    const path = this.path(id);
    let contents: string;
    try { contents = await readFile(path, 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      const envelope: unknown = JSON.parse(contents);
      if (!record(envelope) || typeof envelope.payload !== 'string' || typeof envelope.sha256 !== 'string' || hash(envelope.payload) !== envelope.sha256) throw new Error();
      const payload: unknown = JSON.parse(envelope.payload);
      if (!record(payload) || payload.format !== format || !record(payload.id) || payload.id.workflowId !== id.workflowId || payload.id.workflowRunId !== id.workflowRunId || payload.id.checkpointId !== id.checkpointId) throw new Error();
      validateCheckpoint(payload.checkpoint);
      if (payload.checkpoint.id !== id.checkpointId) throw new Error();
      return payload.checkpoint;
    } catch {
      throw new Error('Corrupt or incompatible checkpoint');
    }
  }

  /** Enumerate persisted snapshots for recovery; ordering does not imply recency. */
  async list(): Promise<Array<{ id: CheckpointId; checkpoint: AgentWorkflowCheckpoint }>> {
    const snapshots: Array<{ id: CheckpointId; checkpoint: AgentWorkflowCheckpoint }> = [];
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      try {
        const envelope: unknown = JSON.parse(await readFile(join(this.directory, name), 'utf8'));
        if (!record(envelope) || typeof envelope.payload !== 'string') throw new Error();
        const payload: unknown = JSON.parse(envelope.payload);
        if (!record(payload) || !record(payload.id)) throw new Error();
        const id = payload.id as unknown as CheckpointId;
        validateId(id);
        if (this.path(id) !== join(this.directory, name)) throw new Error();
        const checkpoint = await this.load(id);
        if (!checkpoint) throw new Error();
        snapshots.push({ id, checkpoint });
      } catch {
        throw new Error('Corrupt or incompatible checkpoint');
      }
    }
    return snapshots;
  }

  /** Permanently fence a handoff before any worker is called. A pre-existing or partial
   * fence is ambiguous and must never be automatically cleared. The directory must be
   * private, durable, and shared by all attempts using this operation key. */
  async claimHandoff(operationKey: string): Promise<void> {
    if (!nonempty(operationKey)) throw new Error('Invalid operation key');
    const path = join(this.directory, `handoff-${hash(JSON.stringify([format, operationKey]))}.lock`);
    let file: Awaited<ReturnType<typeof open>>;
    try { file = await open(path, 'wx', 0o600); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Ambiguous or previously attempted handoff; reconciliation required');
      throw error;
    }
    try { await file.writeFile('handoff attempted\n'); await file.sync(); } finally { await file.close(); }
    const dir = await open(this.directory, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  }

  /** Attach as the runner's onCheckpoint callback; default sync durability awaits each write. */
  onCheckpoint = async (checkpoint: AgentWorkflowCheckpoint, context: Context): Promise<void> => {
    await this.save({ workflowId: context.workflowId, workflowRunId: context.workflowRunId, checkpointId: checkpoint.id }, checkpoint);
  };
}
