import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CheckpointObject, SyncCheckpoint } from './types.js';

export interface CheckpointStore {
  get(jobId: string, targetId: string, object: CheckpointObject): SyncCheckpoint | undefined;
  set(cp: SyncCheckpoint): void | Promise<void>;
  list(jobId?: string): SyncCheckpoint[];
  /** Forgets one checkpoint (a repair asks for a fresh start on that object). */
  delete(jobId: string, targetId: string, object: CheckpointObject): void | Promise<void>;
}

const key = (jobId: string, targetId: string, object: string) => `${jobId}\u0000${targetId}\u0000${object}`;

export class MemoryCheckpointStore implements CheckpointStore {
  protected readonly map = new Map<string, SyncCheckpoint>();

  get(jobId: string, targetId: string, object: CheckpointObject): SyncCheckpoint | undefined {
    return this.map.get(key(jobId, targetId, object));
  }

  set(cp: SyncCheckpoint): void {
    this.map.set(key(cp.jobId, cp.targetId, cp.object), cp);
  }

  list(jobId?: string): SyncCheckpoint[] {
    return [...this.map.values()].filter((c) => !jobId || c.jobId === jobId);
  }

  delete(jobId: string, targetId: string, object: CheckpointObject): void {
    this.map.delete(key(jobId, targetId, object));
  }
}

/** JSON file with atomic replace. Tiny data, so a file is fine; SQLite arrives with the spool buffer. */
export class JsonCheckpointStore extends MemoryCheckpointStore {
  constructor(private readonly file: string) {
    super();
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { checkpoints?: SyncCheckpoint[] };
      for (const cp of parsed.checkpoints ?? []) super.set(cp);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`Cannot read checkpoints ${file}: ${(e as Error).message}`);
    }
  }

  override set(cp: SyncCheckpoint): void {
    super.set(cp);
    this.flush();
  }

  override delete(jobId: string, targetId: string, object: CheckpointObject): void {
    super.delete(jobId, targetId, object);
    this.flush();
  }

  private flush(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ checkpoints: this.list() }, null, 2), 'utf8');
    renameSync(tmp, this.file);
  }
}
