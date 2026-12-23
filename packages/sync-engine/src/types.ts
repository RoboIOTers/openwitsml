/**
 * Configuration and state model for rig→town replication.
 *
 * One job reads a source store and fans out to several town stores: stores, channels with their
 * mapping, a backfill range and per-target status, with every piece of progress checkpointed. See
 * README.md for the algorithm.
 */
import type { LogDataBlock, WitsmlVersion } from '@openwitsml/core';

/** A store, either a daemon connection profile or an inline endpoint (CLI / headless configs). */
export type StoreRef = (
  | { connectionId: string }
  | { url: string; username?: string; password?: string; insecureTls?: boolean }
) & {
  /** Force a schema version for this leg. */
  version?: WitsmlVersion;
};

export function isInlineStore(ref: StoreRef): ref is Extract<StoreRef, { url: string }> {
  return 'url' in ref;
}

/** Per-curve mapping between the rig store and a town store — the "mnemonic & unit customisation". */
export interface ChannelMapping {
  /** Mnemonic on the source (rig) log. */
  source: string;
  /** Mnemonic to write on the target (town) log. Defaults to `source`. */
  target?: string;
  /** Convert to this unit before writing. Must be convertible from the source unit (see units.ts). */
  targetUnit?: string;
  targetDescription?: string;
  targetClassWitsml?: string;
  /** Default true. */
  enabled?: boolean;
}

export interface LogSyncSpec {
  /** uid of the source log. */
  sourceUid: string;
  /** uid on the target; created when missing and `create.logs` is on. Defaults to sourceUid. */
  targetUid?: string;
  /** Name on the target. Defaults to the source name. */
  targetName?: string;
  /**
   * Replicate every source curve (unmapped ones 1:1). Defaults to true when `channels` is empty,
   * false otherwise — i.e. listing channels means "only these".
   */
  selectAllCurves?: boolean;
  channels?: ChannelMapping[];
  /**
   * Rename curves the channel list does not mention through the company mnemonic dictionary
   * (DictionaryEntry). Explicit channel mappings always win. Default false.
   */
  useDictionary?: boolean;
  /** Which dictionary: the id of a named one (per operator, say); default the company dictionary. */
  dictionary?: string;
  batch?: {
    /** Row cap per source request → OptionsIn maxReturnNodes (1.4.1.1). Default 5000. */
    maxRows?: number;
  };
}

export interface ObjectSyncSpec {
  sourceUid: string;
  targetUid?: string;
  targetName?: string;
}

/**
 * One entry of the company mnemonic dictionary: the standard name for a curve, the rig-system names
 * it goes by, and optionally the unit and description the town store should get.
 */
export interface DictionaryEntry {
  /** Standard mnemonic written on the target, e.g. "ROPA". */
  mnemonic: string;
  /** Names the rig systems use for it (matched without regard to case), e.g. ["ROP", "ROP_AVG", "RATE_OF_PEN"]. */
  aliases: string[];
  /** Convert to this unit when the source unit allows it. */
  unit?: string;
  description?: string;
}

/** Every object of these types in the wellbore, copied whole and kept up to date (messages, BHA runs, …). */
export interface OtherObjectsSpec {
  types: string[];
}

/** Object types `objects` may list: whole objects that live under a wellbore. */
export const OTHER_OBJECT_TYPES = ['message', 'bhaRun', 'tubular', 'wbGeometry', 'fluidsReport', 'opsReport', 'rig', 'risk', 'formationMarker', 'cementJob', 'surveyProgram', 'target', 'convCore', 'sidewallCore'];

/**
 * A folder instead of a store: log rows are added to CSV, LAS, WITSML XML or Parquet files as they arrive and whole
 * objects are kept as WITSML XML documents (see folder.ts for the layout). Nothing is read back
 * from a store, so there is no gap scan; the newest file's last row is the resume point.
 */
export interface FolderTarget {
  /** Absolute path of the folder (created when absent). A network share works as long as the daemon's account can write to it. */
  path: string;
  /** Default csv. */
  format?: 'csv' | 'las' | 'xml' | 'parquet';
  /** Time logs: a new file per UTC day (default) or one file that keeps growing. Depth logs are always one file. */
  roll?: 'day' | 'none';
}

export interface SyncTarget {
  id: string;
  name: string;
  /** The town store. Exactly one of `store` and `folder` is set. */
  store?: StoreRef;
  /** Write to files in a folder instead of a store. */
  folder?: FolderTarget;
  /** Create parents/objects on the town store when absent. All default to true. */
  create?: {
    well?: boolean;
    wellbore?: boolean;
    logs?: boolean;
    trajectory?: boolean;
    mudLog?: boolean;
    objects?: boolean;
  };
  /** Rename / re-uid the well and wellbore on this target. */
  well?: { uid?: string; name?: string };
  wellbore?: { uid?: string; name?: string };
  timeLog?: LogSyncSpec;
  depthLog?: LogSyncSpec;
  trajectory?: ObjectSyncSpec;
  mudLog?: ObjectSyncSpec;
  objects?: OtherObjectsSpec;
  /**
   * Carry deletions to this target: trajectory stations removed on the rig are removed in town
   * (1.4.1.1 targets), and whole objects of the `objects` kinds that this job wrote and that vanished
   * on the rig are deleted. Default false: a deletion is a human decision, not a sync side effect,
   * and the gap scan reports what town has that the rig no longer has.
   */
  propagateDeletes?: boolean;
  /**
   * How log rows reach this target. `soap` (default): UpdateInStore with a logData document per batch.
   * `etp`: ChannelDataLoad over the target connection's ETP 1.2 session, no XML and no SOAP round trip
   * per batch; parents, log headers, curve additions, whole objects, gap scans and repairs stay on
   * SOAP. Needs an ETP URL on the target connection and a store that grants ChannelDataLoad; when
   * that is not the case the job says so once and writes over SOAP.
   */
  writeVia?: 'soap' | 'etp';
}

/** A log opened for writing over ETP (ChannelDataLoad), one per target log while the job runs. */
export interface EtpOpenLog {
  /** Where the rows go, for events. */
  readonly url: string;
  /**
   * Sends rows: each block names its columns (the index column included) and carries rows of text
   * values as the 1.x log data does; empty strings are nulls and are not sent. Resolves once the
   * socket has taken the frames. Returns how many values were sent.
   */
  write(blocks: LogDataBlock[]): Promise<number>;
  /** The newest index the store reports across the opened channels (ISO time or depth text), for verification. */
  endIndex(): Promise<string | undefined>;
  close(): Promise<void>;
}

/** Opens target logs for writing over ETP; the daemon's hub provides one per connection. */
export interface EtpRowWriter {
  /**
   * Opens the channels of a target log for load. `mnemonics` are the columns the job writes (index
   * first); `indexMnemonic` names the index column; `indexType` is the 1.x index type of the log.
   */
  open(log: { uidWell: string; uidWellbore: string; uid: string; version?: WitsmlVersion }, mnemonics: string[], indexMnemonic: string, indexType: string | undefined): Promise<EtpOpenLog>;
}

export type RepairMode = 'rescan' | 'resend' | 'replace';

/**
 * A repair on one target object, run while the job is stopped:
 * - `rescan`: audit the window (default: the gap-scan look-back behind the target head, or `from`..`to`)
 *   and re-send rows the target is missing;
 * - `resend`: send every source row in the window again (upsert), then audit; this also overwrites
 *   values that were changed in town;
 * - `replace`: delete the target log or object, forget its checkpoint, and let the next pass
 *   recreate and refill it from the beginning (or from the job's backfill start).
 * For trajectory, mudLog and `objects`, `rescan` and `resend` both mean "send it again now".
 */
export interface RepairRequest {
  targetId: string;
  kind: SyncObjectKind | 'objects';
  mode: RepairMode;
  /** Window start (ISO time or depth) for logs; defaults to the gap-scan look-back behind the target head. */
  from?: string;
  /** Window end; defaults to the target head. */
  to?: string;
}

export interface RepairResult {
  targetId: string;
  kind: RepairRequest['kind'];
  mode: RepairMode;
  window?: { from: string; to: string };
  /** Rows (or stations / intervals / objects) sent by the repair itself. */
  rowsSent: number;
  gapsFound: number;
  gapsFilled: number;
  /** Rows the target has in the window that the source does not. */
  extraOnTarget: number;
  replaced: boolean;
  notes: string[];
}

/** Historical window to (re)play before switching to realtime. */
export interface BackfillRange {
  time?: { from: string; to?: string };
  depth?: { from: number; to?: number };
}

/**
 * Independent coverage audit: compares the set of index values on source vs target over a window
 * behind the target head and re-sends anything missing. Catches rows deleted in town and data the
 * EDR back-inserts behind the head — the cases tail-following can never see.
 */
export interface GapScanConfig {
  /** Default true. */
  enabled?: boolean;
  /** ISO-8601 duration behind the target head to audit on time logs. Default PT6H. */
  lookbackTime?: string;
  /** Index units behind the target head to audit on depth logs. Default 500. */
  lookbackDepth?: number;
  /**
   * Seconds between audits of one log (the first pass always audits). Default 900: a scan re-reads
   * the whole window from both stores, so on a 5 s poll a per-run cadence would hammer the rig.
   */
  everySeconds?: number;
  /** Older form: audit on every Nth run instead. Honoured when set. */
  everyRuns?: number;
}

export interface SyncJobConfig {
  id: string;
  name: string;
  /** Daemon starts enabled jobs on boot. */
  enabled?: boolean;
  source: StoreRef & {
    uidWell: string;
    uidWellbore: string;
    /**
     * Follow the rig store's active well: when a newer active wellbore appears (next well, sidetrack),
     * the daemon moves this job's source to it, picks its first time log, depth log, trajectory and
     * mud log, and restarts the job. Use `{uid}` templates on the target so the town copies keep apart.
     */
    followActiveWell?: boolean;
  };
  targets: SyncTarget[];
  backfill?: BackfillRange;
  /** Polling cadence per object kind, ms. */
  intervals?: {
    timeLog?: number;
    depthLog?: number;
    trajectory?: number;
    mudLog?: number;
    objects?: number;
  };
  gapScan?: GapScanConfig;
  logging?: {
    /** Emit an event per WMLS round-trip. */
    queries?: boolean;
  };
}

export interface ResolvedTarget extends SyncTarget {
  create: Required<NonNullable<SyncTarget['create']>>;
}

export interface ResolvedJobConfig extends SyncJobConfig {
  enabled: boolean;
  targets: ResolvedTarget[];
  intervals: Required<NonNullable<SyncJobConfig['intervals']>>;
  gapScan: Required<Omit<GapScanConfig, 'everyRuns'>> & { everyRuns?: number };
  logging: Required<NonNullable<SyncJobConfig['logging']>>;
}

export function applyJobDefaults(cfg: SyncJobConfig): ResolvedJobConfig {
  if (!cfg.id || !cfg.name) throw new Error('Job needs id and name');
  if (!cfg.source?.uidWell || !cfg.source?.uidWellbore) throw new Error('Job source needs uidWell and uidWellbore');
  if (!cfg.targets?.length) throw new Error('Job needs at least one target');
  for (const t of cfg.targets) {
    if (Boolean(t.store) === Boolean(t.folder)) throw new Error(`Target ${t.id || '?'} needs either a store or a folder`);
    if (t.folder) {
      if (!t.folder.path?.trim()) throw new Error(`Target ${t.id} needs a folder path`);
      if (t.folder.format && !['csv', 'las', 'xml', 'parquet'].includes(t.folder.format)) throw new Error(`Target ${t.id}: folder format is csv, las, xml or parquet`);
      if (t.folder.roll && t.folder.roll !== 'day' && t.folder.roll !== 'none') throw new Error(`Target ${t.id}: folder roll is day or none`);
    }
  }
  return {
    ...cfg,
    enabled: cfg.enabled ?? false,
    targets: cfg.targets.map((t) => ({
      ...t,
      create: { well: true, wellbore: true, logs: true, trajectory: true, mudLog: true, objects: true, ...t.create },
    })),
    intervals: { timeLog: 5_000, depthLog: 15_000, trajectory: 60_000, mudLog: 60_000, objects: 120_000, ...cfg.intervals },
    gapScan: { enabled: true, lookbackTime: 'PT6H', lookbackDepth: 500, everySeconds: 900, ...cfg.gapScan },
    logging: { queries: false, ...cfg.logging },
  };
}

export type SyncObjectKind = 'timeLog' | 'depthLog' | 'trajectory' | 'mudLog';

/** Checkpoint key: one of the kinds above, or `obj:<type>:<uid>` for a whole object kept by `objects`. */
export type CheckpointObject = SyncObjectKind | `obj:${string}`;

/** Durable progress marker per (job, target, object). The target store's own end index is the resume point; this records what we confirmed. */
export interface SyncCheckpoint {
  jobId: string;
  targetId: string;
  object: CheckpointObject;
  /** Last index confirmed present on the target (ISO time or depth as string). */
  lastTargetIndex?: string;
  /** Last index seen on the source. */
  lastSourceIndex?: string;
  rowsWrittenTotal: number;
  updatedAt: string;
}

export type SyncPhase = 'idle' | 'running' | 'realtime' | 'error' | 'stopped';

export interface ObjectStatus {
  lastSourceIndex?: string;
  lastTargetIndex?: string;
  /** Source head minus target head: seconds for time logs, index units for depth logs. */
  lag?: number;
  rowsWrittenTotal: number;
  rowsWrittenLastRun: number;
  lastSyncAt?: string;
  lastRunMs?: number;
  /** Rows the gap scanner found missing on the target, cumulative. */
  gapsFound?: number;
  /** Rows the gap scanner re-sent and verified, cumulative. */
  gapsFilled?: number;
  lastGapScanAt?: string;
  /** Rows per write this pass: the job's cap, bounded by the target's limits, halved while writes time out. */
  batchRows?: number;
  /** Rows the last gap scan found on the target that the source does not have (deleted or re-indexed on the rig). */
  extraOnTarget?: number;
  /** Data-quality figures over the rows of the last pass that moved data (see quality.ts). */
  quality?: { rows: number; issues: string[]; mostlyNull: string[]; frozen: string[]; spiky: string[]; duplicateIndices: number };
  /** How the last pass wrote rows: over SOAP, over ETP 1.2 ChannelDataLoad, or to files in a folder. */
  writeVia?: 'soap' | 'etp' | 'file';
  /** Folder targets: the file the last rows went to. */
  lastFile?: string;
}

export interface SyncTargetStatus {
  targetId: string;
  phase: SyncPhase;
  timeLog?: ObjectStatus;
  depthLog?: ObjectStatus;
  /** For whole-object kinds, rows = stations / geology intervals written; indices = source change fingerprint. */
  trajectory?: ObjectStatus;
  mudLog?: ObjectStatus;
  /** Per object type kept by `objects`: how many the source has and how many were written. */
  objects?: Record<string, { count: number; written: number; lastSyncAt?: string }>;
  /** `repeats`: how many passes in a row ended with this same message; `side`: which store the failure came from. */
  lastError?: { at: string; message: string; code?: number; repeats?: number; side?: 'source' | 'target' | 'unknown' };
}

export interface SyncJobStatus {
  jobId: string;
  phase: SyncPhase;
  startedAt?: string;
  lastRunAt?: string;
  runs: number;
  targets: SyncTargetStatus[];
  /** Names of the source well and wellbore, read on the first pass, for screens that show more than uids. */
  sourceWellName?: string;
  sourceWellboreName?: string;
  /** While passes fail: how long the loop is waiting before the next attempt, and how many failed in a row. */
  backoffMs?: number;
  consecutiveFailures?: number;
}

export interface SyncEvent {
  at: string;
  jobId: string;
  targetId?: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  data?: Record<string, unknown>;
}
