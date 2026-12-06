import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType, StatementSync } from 'node:sqlite';
import type { CheckpointStore, SyncCheckpoint, SyncEvent, SyncJobConfig, SyncObjectKind } from '@openwitsml/sync-engine';

/**
 * One SQLite file (`openwitsml.db` in the data directory) for everything OpenWITSML must remember:
 * store connections, sync jobs, checkpoints, the audit trail of store writes, and sync events.
 *
 * Uses node:sqlite (built into Node ≥ 22.13), so there is no native module to compile. WAL mode lets
 * the daemon and the CLI use the same file at once. Records are kept as JSON beside a few indexed
 * columns, so their shape can grow without migrations; the audit and event tables are columns
 * because they are searched.
 */

// Loaded through require: bundlers and test runners (Vite 5) do not yet treat node:sqlite as a built-in.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
type DatabaseSync = DatabaseSyncType;

export const STATE_FILE = 'openwitsml.db';
const SCHEMA_VERSION = 3;

export type AuditOrigin = 'ui' | 'cli' | 'api' | 'sync' | 'copy' | 'wits';

export interface AuditEntry {
  id?: number;
  at: string;
  /** Who: the signed-in user once logins exist; until then the OS account plus origin. */
  actor: string;
  origin: AuditOrigin;
  /** add | update | delete for store writes; connection.* / job.* for configuration changes. */
  action: string;
  /** Store the write went to: its connection name or URL. */
  store?: string;
  storeUrl?: string;
  objectType?: string;
  uidWell?: string;
  uidWellbore?: string;
  uid?: string;
  /** Store return code (1 = success) or undefined for configuration changes. */
  result?: number;
  ok: boolean;
  message?: string;
  /** The document sent, for store writes (log data truncated). */
  document?: string;
}

export interface AuditFilter {
  limit?: number;
  before?: number;
  uidWell?: string;
  action?: string;
  origin?: AuditOrigin;
  okOnly?: boolean;
}

export interface EventFilter {
  jobId?: string;
  minLevel?: SyncEvent['level'];
  since?: string;
  limit?: number;
}

const LEVELS: SyncEvent['level'][] = ['debug', 'info', 'warn', 'error'];
/** Store-write documents above this size keep their head and a note; log data can run to megabytes. */
const MAX_DOCUMENT = 64 * 1024;

/** `%APPDATA%\\openwitsml` (or OPENWITSML_DATA_DIR): shared by the daemon and the CLI. */
export function defaultDataDir(): string {
  if (process.env.OPENWITSML_DATA_DIR) return process.env.OPENWITSML_DATA_DIR;
  const base = process.env.APPDATA ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  return join(base, 'openwitsml');
}

export function defaultActor(): string {
  try {
    return userInfo().username;
  } catch {
    return 'unknown';
  }
}

export class StateDb {
  readonly db: DatabaseSync;
  readonly file: string;

  constructor(file: string) {
    this.file = file;
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // WAL so the daemon and the CLI can share the file; synchronous=FULL because rig PCs lose power and
    // the WITS0 spool is the only copy of rows the store has not confirmed (NORMAL would survive a
    // crash but not a power cut); journal_size_limit so the WAL file shrinks back after a busy spell.
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_size_limit = 67108864; PRAGMA temp_store = MEMORY;');
    this.migrate();
  }

  private readonly statements = new Map<string, StatementSync>();

  /** Prepared once per distinct SQL text: the spool and audit paths run the same statements all day. */
  private stmt(sql: string): StatementSync {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  /**
   * Housekeeping for a process that runs for months: folds the WAL back into the main file and
   * truncates it, and lets SQLite refresh its planner statistics. The daemon calls it a few times a
   * day; it is cheap when there is nothing to do.
   */
  maintain(): void {
    if (this.file === ':memory:') return;
    // optimize first: it may write statistics, which would otherwise land in a fresh WAL.
    this.db.exec('PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE);');
  }

  /** Opens `<dataDir>/openwitsml.db`, importing the JSON files earlier versions wrote. */
  static open(dataDir: string): StateDb {
    const s = new StateDb(join(dataDir, STATE_FILE));
    s.importJsonFiles(dataDir);
    return s;
  }

  close(): void {
    try {
      if (this.file !== ':memory:') this.db.exec('PRAGMA optimize;');
    } catch {
      /* closing anyway */
    }
    this.statements.clear();
    this.db.close();
  }

  // ------------------------------------------------------------ records

  /** All JSON records of a kind ('connection' | 'job'), oldest first. */
  records<T>(kind: string): T[] {
    const rows = this.stmt('SELECT json FROM records WHERE kind = ? ORDER BY created_at, id').all(kind) as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json) as T);
  }

  putRecord(kind: string, id: string, value: unknown): void {
    const now = new Date().toISOString();
    this.db
      .prepare('INSERT INTO records (kind, id, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at')
      .run(kind, id, JSON.stringify(value), now, now);
  }

  deleteRecord(kind: string, id: string): boolean {
    return Number(this.stmt('DELETE FROM records WHERE kind = ? AND id = ?').run(kind, id).changes) > 0;
  }

  /** Replace every record of a kind in one transaction (bulk save). */
  replaceRecords(kind: string, items: Array<{ id: string; value: unknown }>): void {
    this.tx(() => {
      const keep = new Set(items.map((i) => i.id));
      for (const { id } of this.stmt('SELECT id FROM records WHERE kind = ?').all(kind) as Array<{ id: string }>) {
        if (!keep.has(id)) this.deleteRecord(kind, id);
      }
      for (const i of items) this.putRecord(kind, i.id, i.value);
    });
  }

  // -------------------------------------------------------- checkpoints

  checkpointStore(): CheckpointStore {
    const stmt = (sql: string) => this.stmt(sql);
    return {
      get(jobId: string, targetId: string, object: SyncObjectKind): SyncCheckpoint | undefined {
        const r = stmt('SELECT json FROM checkpoints WHERE job_id = ? AND target_id = ? AND object = ?').get(jobId, targetId, object) as { json: string } | undefined;
        return r ? (JSON.parse(r.json) as SyncCheckpoint) : undefined;
      },
      set(cp: SyncCheckpoint): void {
        stmt('INSERT INTO checkpoints (job_id, target_id, object, json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(job_id, target_id, object) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at').run(
          cp.jobId,
          cp.targetId,
          cp.object,
          JSON.stringify(cp),
          cp.updatedAt,
        );
      },
      list(jobId?: string): SyncCheckpoint[] {
        const rows = (jobId ? stmt('SELECT json FROM checkpoints WHERE job_id = ? ORDER BY target_id, object').all(jobId) : stmt('SELECT json FROM checkpoints ORDER BY job_id, target_id, object').all()) as Array<{ json: string }>;
        return rows.map((r) => JSON.parse(r.json) as SyncCheckpoint);
      },
      delete(jobId: string, targetId: string, object: string): void {
        stmt('DELETE FROM checkpoints WHERE job_id = ? AND target_id = ? AND object = ?').run(jobId, targetId, object);
      },
    };
  }

  // ----------------------------------------------------------- delivery

  /** Adds a batch of rows to the ledger: one row per day, job, target and object (the proof of delivery). */
  deliveryAdd(e: { at: string; jobId: string; targetId: string; object: string; rows: number; upTo?: string }): void {
    const day = e.at.slice(0, 10);
    this.db
      .prepare(
        `INSERT INTO delivery (day, job_id, target_id, object, rows, first_index, last_index, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day, job_id, target_id, object) DO UPDATE SET rows = rows + excluded.rows, first_index = COALESCE(first_index, excluded.first_index), last_index = COALESCE(excluded.last_index, last_index), updated_at = excluded.updated_at`,
      )
      .run(day, e.jobId, e.targetId, e.object, e.rows, e.upTo ?? null, e.upTo ?? null, e.at);
  }

  delivery(f: { jobId?: string; targetId?: string; from?: string; to?: string; limit?: number } = {}): Array<{ day: string; jobId: string; targetId: string; object: string; rows: number; firstIndex?: string; lastIndex?: string; updatedAt: string }> {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (f.jobId) (where.push('job_id = ?'), args.push(f.jobId));
    if (f.targetId) (where.push('target_id = ?'), args.push(f.targetId));
    if (f.from) (where.push('day >= ?'), args.push(f.from.slice(0, 10)));
    if (f.to) (where.push('day <= ?'), args.push(f.to.slice(0, 10)));
    const rows = this.stmt(`SELECT * FROM delivery ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY day DESC, job_id, target_id, object LIMIT ?`).all(...args, Math.min(f.limit ?? 5000, 100_000)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ day: String(r.day), jobId: String(r.job_id), targetId: String(r.target_id), object: String(r.object), rows: Number(r.rows), firstIndex: (r.first_index as string | null) ?? undefined, lastIndex: (r.last_index as string | null) ?? undefined, updatedAt: String(r.updated_at) }));
  }

  deleteCheckpoints(jobId: string): void {
    this.stmt('DELETE FROM checkpoints WHERE job_id = ?').run(jobId);
  }

  // -------------------------------------------------------------- audit

  audit(entry: Omit<AuditEntry, 'id' | 'at' | 'actor'> & { at?: string; actor?: string }): number {
    let doc = entry.document;
    if (doc && doc.length > MAX_DOCUMENT) doc = `${doc.slice(0, MAX_DOCUMENT)}\n<!-- truncated: ${doc.length} characters in all -->`;
    const r = this.db
      .prepare(
        'INSERT INTO audit (at, actor, origin, action, store, store_url, object_type, uid_well, uid_wellbore, uid, result, ok, message, document) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        entry.at ?? new Date().toISOString(),
        entry.actor ?? defaultActor(),
        entry.origin,
        entry.action,
        entry.store ?? null,
        entry.storeUrl ?? null,
        entry.objectType ?? null,
        entry.uidWell ?? null,
        entry.uidWellbore ?? null,
        entry.uid ?? null,
        entry.result ?? null,
        entry.ok ? 1 : 0,
        entry.message ?? null,
        doc ?? null,
      );
    return Number(r.lastInsertRowid);
  }

  auditEntries(f: AuditFilter = {}): AuditEntry[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (f.before) (where.push('id < ?'), args.push(f.before));
    if (f.uidWell) (where.push('uid_well = ?'), args.push(f.uidWell));
    if (f.action) (where.push('action = ?'), args.push(f.action));
    if (f.origin) (where.push('origin = ?'), args.push(f.origin));
    if (f.okOnly) where.push('ok = 1');
    const sql = `SELECT * FROM audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
    const rows = this.stmt(sql).all(...args, Math.min(f.limit ?? 200, 5000)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      at: String(r.at),
      actor: String(r.actor),
      origin: r.origin as AuditOrigin,
      action: String(r.action),
      store: (r.store as string | null) ?? undefined,
      storeUrl: (r.store_url as string | null) ?? undefined,
      objectType: (r.object_type as string | null) ?? undefined,
      uidWell: (r.uid_well as string | null) ?? undefined,
      uidWellbore: (r.uid_wellbore as string | null) ?? undefined,
      uid: (r.uid as string | null) ?? undefined,
      result: r.result === null ? undefined : Number(r.result),
      ok: r.ok === 1,
      message: (r.message as string | null) ?? undefined,
      document: (r.document as string | null) ?? undefined,
    }));
  }

  // ------------------------------------------------------------- events

  /** Persists sync events (debug excluded) so the dashboard and alerts survive a restart. */
  event(e: SyncEvent): void {
    if (e.level === 'debug') return;
    this.stmt('INSERT INTO events (at, job_id, target_id, level, message, data) VALUES (?, ?, ?, ?, ?, ?)').run(e.at, e.jobId, e.targetId ?? null, e.level, e.message, e.data ? JSON.stringify(e.data) : null);
  }

  events(f: EventFilter = {}): SyncEvent[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (f.jobId) (where.push('job_id = ?'), args.push(f.jobId));
    if (f.since) (where.push('at >= ?'), args.push(f.since));
    if (f.minLevel) (where.push(`level IN (${LEVELS.slice(LEVELS.indexOf(f.minLevel)).map(() => '?').join(',')})`), args.push(...LEVELS.slice(LEVELS.indexOf(f.minLevel))));
    const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
    const rows = this.stmt(sql).all(...args, Math.min(f.limit ?? 200, 10000)) as Array<Record<string, unknown>>;
    return rows
      .map((r) => ({ at: String(r.at), jobId: String(r.job_id), targetId: (r.target_id as string | null) ?? undefined, level: r.level as SyncEvent['level'], message: String(r.message), data: r.data ? (JSON.parse(String(r.data)) as Record<string, unknown>) : undefined }))
      .reverse();
  }

  /** Drops events older than `days` (default 30). Audit entries are kept unless pruneAudit is asked for. */
  pruneEvents(days = 30): number {
    const cutoff = new Date(Date.now() - days * 864e5).toISOString();
    return Number(this.stmt('DELETE FROM events WHERE at < ?').run(cutoff).changes);
  }

  /** Drops audit entries older than `days`. Off by default: the daemon calls it only with OPENWITSML_AUDIT_DAYS set. */
  pruneAudit(days: number): number {
    const cutoff = new Date(Date.now() - days * 864e5).toISOString();
    return Number(this.stmt('DELETE FROM audit WHERE at < ?').run(cutoff).changes);
  }

  /** What the database holds and how much disk it takes, for the dashboard. */
  usage(): { file: string; bytes: number; records: number; checkpoints: number; audit: number; events: number; spool: number } {
    const count = (table: string) => Number((this.stmt(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    let bytes = 0;
    if (this.file !== ':memory:') {
      for (const f of [this.file, `${this.file}-wal`]) if (existsSync(f)) bytes += statSync(f).size;
    }
    return { file: this.file, bytes, records: count('records'), checkpoints: count('checkpoints'), audit: count('audit'), events: count('events'), spool: count('wits_spool') };
  }

  // ------------------------------------------------------- WITS0 spool

  /**
   * Durable buffer for rows received from a WITS0 feed: rows are spooled as they arrive and removed
   * only after the target store confirms them, so a store outage or a daemon restart loses nothing.
   */
  spoolAdd(feedId: string, rows: Array<{ time: string; values: string[] }>): void {
    if (!rows.length) return;
    const ins = this.stmt('INSERT INTO wits_spool (feed_id, time, vals) VALUES (?, ?, ?)');
    this.tx(() => {
      for (const r of rows) ins.run(feedId, r.time, JSON.stringify(r.values));
    });
  }

  /** Oldest spooled rows first, up to `limit`; `id` is what spoolDrop takes. */
  spoolPeek(feedId: string, limit: number): Array<{ id: number; time: string; values: string[] }> {
    const rows = this.stmt('SELECT id, time, vals FROM wits_spool WHERE feed_id = ? ORDER BY id LIMIT ?').all(feedId, limit) as Array<{ id: number; time: string; vals: string }>;
    return rows.map((r) => ({ id: Number(r.id), time: r.time, values: JSON.parse(r.vals) as string[] }));
  }

  /** Removes spooled rows up to and including `maxId` once the store has them. */
  spoolDrop(feedId: string, maxId: number): void {
    this.stmt('DELETE FROM wits_spool WHERE feed_id = ? AND id <= ?').run(feedId, maxId);
  }

  spoolCount(feedId: string): number {
    return Number((this.stmt('SELECT COUNT(*) AS n FROM wits_spool WHERE feed_id = ?').get(feedId) as { n: number }).n);
  }

  spoolClear(feedId: string): void {
    this.stmt('DELETE FROM wits_spool WHERE feed_id = ?').run(feedId);
  }

  /** Keeps only the newest `keep` rows of a feed's spool; returns how many older rows were dropped. */
  spoolTrim(feedId: string, keep: number): number {
    const edge = this.stmt('SELECT id FROM wits_spool WHERE feed_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?').get(feedId, Math.max(0, keep - 1)) as { id: number } | undefined;
    if (!edge) return 0;
    return Number(this.stmt('DELETE FROM wits_spool WHERE feed_id = ? AND id < ?').run(feedId, edge.id).changes);
  }

  // ------------------------------------------------------------ internals

  private tx(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private migrate(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const row = this.stmt("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string } | undefined;
    const current = row ? Number(row.value) : 0;
    if (current > SCHEMA_VERSION) throw new Error(`${this.file} was written by a newer OpenWITSML (schema ${current}); upgrade this one`);
    if (current < 1) {
      this.tx(() => {
        this.db.exec(`
          CREATE TABLE records (kind TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (kind, id));
          CREATE TABLE checkpoints (job_id TEXT NOT NULL, target_id TEXT NOT NULL, object TEXT NOT NULL, json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (job_id, target_id, object));
          CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, origin TEXT NOT NULL, action TEXT NOT NULL,
            store TEXT, store_url TEXT, object_type TEXT, uid_well TEXT, uid_wellbore TEXT, uid TEXT, result INTEGER, ok INTEGER NOT NULL, message TEXT, document TEXT);
          CREATE INDEX audit_well ON audit (uid_well, id);
          CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, job_id TEXT NOT NULL, target_id TEXT, level TEXT NOT NULL, message TEXT NOT NULL, data TEXT);
          CREATE INDEX events_job ON events (job_id, id);
          CREATE INDEX events_at ON events (at);
        `);
        this.setSchema(1);
      });
    }
    if (current < 2) {
      this.tx(() => {
        this.db.exec(`
          CREATE TABLE wits_spool (id INTEGER PRIMARY KEY AUTOINCREMENT, feed_id TEXT NOT NULL, time TEXT NOT NULL, vals TEXT NOT NULL);
          CREATE INDEX wits_spool_feed ON wits_spool (feed_id, id);
        `);
        this.setSchema(2);
      });
    }
    if (current < 3) {
      this.tx(() => {
        this.db.exec(`
          CREATE TABLE delivery (day TEXT NOT NULL, job_id TEXT NOT NULL, target_id TEXT NOT NULL, object TEXT NOT NULL, rows INTEGER NOT NULL,
            first_index TEXT, last_index TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (day, job_id, target_id, object));
        `);
        this.setSchema(3);
      });
    }
  }

  private setSchema(v: number): void {
    this.stmt("INSERT INTO meta (key, value) VALUES ('schema', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(v));
  }

  /**
   * One-time import of connections.json, jobs.json and checkpoints.json (written by earlier
   * versions). Each file is renamed `*.imported.json` afterwards, so it is kept but never read again.
   */
  importJsonFiles(dataDir: string): string[] {
    const imported: string[] = [];
    const take = <T>(name: string, key: string, apply: (items: T[]) => void) => {
      const file = join(dataDir, name);
      if (!existsSync(file)) return;
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, T[] | undefined>;
      this.tx(() => apply(parsed[key] ?? []));
      renameSync(file, file.replace(/\.json$/, '.imported.json'));
      imported.push(name);
    };
    take<{ id: string }>('connections.json', 'connections', (items) => items.forEach((c) => this.putRecord('connection', c.id, c)));
    take<SyncJobConfig>('jobs.json', 'jobs', (items) => items.forEach((j) => this.putRecord('job', j.id, j)));
    const cps = this.checkpointStore();
    take<SyncCheckpoint>('checkpoints.json', 'checkpoints', (items) => items.forEach((c) => cps.set(c)));
    return imported;
  }
}
