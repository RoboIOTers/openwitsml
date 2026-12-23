import { convertDocument, idOnlyQuery, parseMudLogs, parseTrajectories, TransportError, WitsmlError, type IndexType, type Log, type ServerCapabilities, type WitsmlClient, type WitsmlVersion } from '@openwitsml/core';
import type { CheckpointStore } from './checkpoints.js';
import { compareIndex, endIndexOf, indexBefore, indexKey, indexKind, lagBetween, parseDuration, type IndexKind } from './indexes.js';
import { addCurvesXml, logDataXml, mapBlock, planChannels, reconcileWithTarget, targetLogHeaderFromSource, targetLogHeaderXml, type ChannelPlan, type TargetLogIdentity } from './mapping.js';
import {
  applyJobDefaults,
  type LogSyncSpec,
  type ObjectStatus,
  type ObjectSyncSpec,
  type RepairRequest,
  type RepairResult,
  type ResolvedJobConfig,
  type ResolvedTarget,
  type StoreRef,
  type SyncEvent,
  type SyncJobConfig,
  type SyncJobStatus,
  type SyncObjectKind,
  type SyncTargetStatus,
  type DictionaryEntry,
  type EtpOpenLog,
  type EtpRowWriter,
  type OtherObjectsSpec,
} from './types.js';
import { rewriteObjectDocument } from './xmlrewrite.js';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { FolderLogWriter, objectFilePath, safeName, writeObjectFile } from './folder.js';

/** The store of a store target; a folder target has none. */
function storeOf(target: ResolvedTarget): StoreRef {
  if (!target.store) throw new Error(`Target ${target.id} writes to a folder, not a store`);
  return target.store;
}
import { assessRows, foldQuality, newQualityState, qualitySummary, type QualityReport, type QualityState } from './quality.js';

export interface SyncDeps {
  /** Resolves a StoreRef to a (cached) client. The daemon maps connectionIds; the CLI builds inline endpoints. */
  clientFor(ref: StoreRef): WitsmlClient;
  checkpoints: CheckpointStore;
  onEvent?: (e: SyncEvent) => void;
  /** The mnemonic dictionary a log asks for (`spec.dictionary`, else the company one), read on every pass so edits apply without a restart. */
  dictionary?: (id?: string) => DictionaryEntry[];
  /**
   * A row writer over ETP 1.2 for a target store (the daemon's hub), for targets with `writeVia: 'etp'`;
   * resolves undefined when the store has no ETP endpoint or its session cannot load channels.
   */
  etpWriterFor?(ref: StoreRef): Promise<EtpRowWriter | undefined>;
  /** Injectable for tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => Date;
}

interface PreparedLog {
  srcLog: Log;
  srcIds: { uidWell: string; uidWellbore: string; uid: string };
  ik: IndexKind;
  dir: 1 | -1;
  plan: ChannelPlan;
  ids: TargetLogIdentity;
  tgtLog: Log;
  cap: number;
}

interface TargetContext {
  src: WitsmlClient;
  tgt: WitsmlClient;
  /** Schema version each side speaks; documents are converted when they differ. */
  srcVersion: WitsmlVersion;
  tgtVersion: WitsmlVersion;
  tgtWellUid: string;
  tgtWellName: string;
  tgtWbUid: string;
  tgtWbName: string;
}

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      signal.removeEventListener('abort', done);
      clearTimeout(t);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Failing passes wait longer each time, up to this, before the next attempt. */
const MAX_BACKOFF_MS = 5 * 60_000;
/** A repeated failure is logged on the first pass and then every Nth. */
const REPEAT_LOG_EVERY = 20;
/** Adaptive batches never shrink below this. */
const MIN_BATCH_ROWS = 50;
/** Clean passes before a shrunk batch is doubled back. */
const CLEAN_PASSES_TO_GROW = 5;

/** FNV-1a over the document — change detection when a store does not report dTimLastChange. */
function fingerprint(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `fnv:${h.toString(16)}:${s.length}`;
}

/**
 * One replication job: a source well/wellbore on the rig store fanned out to N target stores.
 *
 * Per target and per log, every run does: ensure parents exist → ensure the target log exists with
 * the mapped curve set → resume from the TARGET's own end index (the store is the source of truth,
 * so a wiped town store simply re-fills) → pull source rows in bounded batches → map/convert → write →
 * verify the target's end index moved → checkpoint → repeat until caught up.
 */
export class SyncJobRunner {
  readonly config: ResolvedJobConfig;
  readonly status: SyncJobStatus;
  readonly events: SyncEvent[] = [];
  private readonly deps: SyncDeps;
  private abort?: AbortController;
  private loopPromise?: Promise<void>;
  private running = false;
  /** Mapping notes already reported, so a warning is not repeated every pass. */
  private readonly noted = new Set<string>();
  /** Logs opened for writing over ETP, by target, kind and column set; null = ETP asked for but not available (said once). */
  private readonly etpLogs = new Map<string, EtpOpenLog | null>();

  constructor(config: SyncJobConfig, deps: SyncDeps) {
    this.config = applyJobDefaults(config);
    this.deps = deps;
    this.status = {
      jobId: this.config.id,
      phase: 'idle',
      runs: 0,
      targets: this.config.targets.map((t) => ({ targetId: t.id, phase: 'idle' })),
    };
    for (const cp of deps.checkpoints.list(this.config.id)) {
      if (cp.object.startsWith('obj:')) continue; // per-object fingerprints of `objects`, not a status kind
      const ts = this.targetStatus(cp.targetId);
      ts[cp.object as SyncObjectKind] = { lastSourceIndex: cp.lastSourceIndex, lastTargetIndex: cp.lastTargetIndex, rowsWrittenTotal: cp.rowsWrittenTotal, rowsWrittenLastRun: 0, lastSyncAt: cp.updatedAt };
    }
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Starts the continuous loop (realtime tail-follow). */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    this.status.phase = 'running';
    this.status.startedAt = this.now();
    this.emit('info', `job started`);
    this.loopPromise = this.loop(this.abort.signal);
  }

  /** Closes the channels opened for ETP writes; they are reopened on the next write. */
  private async closeEtpLogs(): Promise<void> {
    const open = [...this.etpLogs.values()].filter((l): l is EtpOpenLog => Boolean(l));
    this.etpLogs.clear();
    await Promise.all(open.map((l) => l.close().catch(() => undefined)));
  }

  /**
   * Writes mapped rows to the target log: over ETP 1.2 ChannelDataLoad when the target asks for it and
   * the store can take it, else as a logData document over SOAP. Returns which way the rows went.
   */
  private async writeRows(target: ResolvedTarget, ctx: TargetContext, p: Pick<PreparedLog, 'ids' | 'plan' | 'srcLog'>, kind: SyncObjectKind, blocks: import('@openwitsml/core').LogDataBlock[]): Promise<'soap' | 'etp'> {
    if (target.writeVia === 'etp') {
      const open = await this.etpLog(target, p, kind);
      if (open) {
        try {
          await open.write(blocks);
          return 'etp';
        } catch (e) {
          // The session dropped or the store refused: reopen next time; this pass fails like a SOAP failure would.
          this.etpLogs.delete(this.etpKey(target, p, kind));
          await open.close().catch(() => undefined);
          throw new Error(`ETP write to ${open.url} failed: ${errorMessage(e)}`);
        }
      }
    }
    await ctx.tgt.updateInStore('log', logDataXml(ctx.tgtVersion, p.ids, blocks, p.srcLog.indexType));
    return 'soap';
  }

  private etpKey(target: ResolvedTarget, p: Pick<PreparedLog, 'ids' | 'plan'>, kind: SyncObjectKind): string {
    return `${target.id}|${kind}|${p.ids.uid}|${p.plan.columns.map((c) => c.target).join(',')}`;
  }

  /** The target log's channels opened over ETP, or null when ETP writing is not available for this target (said once per job). */
  private async etpLog(target: ResolvedTarget, p: Pick<PreparedLog, 'ids' | 'plan' | 'srcLog'>, kind: SyncObjectKind): Promise<EtpOpenLog | null> {
    const key = this.etpKey(target, p, kind);
    const cached = this.etpLogs.get(key);
    if (cached !== undefined) return cached;
    let open: EtpOpenLog | null = null;
    let why = 'the daemon has no ETP writer for this store';
    try {
      const store = storeOf(target);
      const writer = this.deps.etpWriterFor ? await this.deps.etpWriterFor(store) : undefined;
      if (writer) {
        open = await writer.open({ ...p.ids, version: store.version },p.plan.columns.map((c) => c.target), p.plan.indexTarget, p.srcLog.indexType);
      } else why = 'the target connection has no ETP URL, or its session is not ETP 1.2 with ChannelDataLoad';
    } catch (e) {
      why = errorMessage(e);
    }
    this.etpLogs.set(key, open);
    if (open) this.emit('info', `${kind}: rows go over ETP 1.2 (ChannelDataLoad) to ${open.url}`, { targetId: target.id, kind, writeVia: 'etp' });
    else this.emit('warn', `${kind}: writeVia is etp but ${why}; writing over SOAP`, { targetId: target.id, kind, writeVia: 'soap' });
    return open;
  }

  async stop(): Promise<void> {
    if (!this.running) {
      await this.closeEtpLogs();
      return;
    }
    this.running = false;
    this.abort?.abort();
    await this.loopPromise?.catch(() => undefined);
    await this.closeEtpLogs();
    this.status.phase = 'stopped';
    for (const t of this.status.targets) if (t.phase !== 'error') t.phase = 'stopped';
    this.emit('info', 'job stopped');
  }

  private wake?: () => void;
  private poked = false;

  /**
   * New data is waiting on the source (an ETP push, say): run the next pass now instead of at the end
   * of the poll interval. A poke during a pass makes the next pass start straight after it.
   */
  poke(): void {
    if (this.wake) this.wake();
    else this.poked = true;
  }

  private consecutiveFailures = 0;
  /** Adaptive batch size per target and log kind: halved on a timeout, doubled back after clean passes. */
  private readonly batches = new Map<string, { rows: number; clean: number }>();

  private async loop(signal: AbortSignal): Promise<void> {
    const sleep = this.deps.sleep ?? defaultSleep;
    const base = this.config.intervals.timeLog;
    while (!signal.aborted) {
      let failed: boolean;
      try {
        await this.runOnce(signal);
        failed = this.status.targets.some((t) => t.phase === 'error');
      } catch (e) {
        failed = true;
        this.emit('error', errorMessage(e));
      }
      if (signal.aborted) break;
      this.consecutiveFailures = failed ? this.consecutiveFailures + 1 : 0;
      this.status.consecutiveFailures = this.consecutiveFailures || undefined;
      if (!failed) {
        this.status.backoffMs = undefined;
        if (this.poked) {
          this.poked = false;
          continue;
        }
        await Promise.race([sleep(base, signal), new Promise<void>((r) => (this.wake = r))]);
        this.wake = undefined;
        continue;
      }
      // While passes fail, wait longer each time (capped, jittered) and ignore pokes: a store that is
      // down is asked again every few minutes, not every tick.
      const backoff = Math.min(MAX_BACKOFF_MS, base * 2 ** Math.min(this.consecutiveFailures, 12));
      const wait = Math.round(backoff * (0.9 + Math.random() * 0.2));
      this.status.backoffMs = wait;
      this.poked = false;
      this.emit('debug', `next attempt in ${Math.round(wait / 1000)} s (${this.consecutiveFailures} failed pass${this.consecutiveFailures === 1 ? '' : 'es'} in a row)`);
      await sleep(wait, signal);
    }
  }

  /**
   * One pass over every target: catch each configured log up to the source head.
   * In headless `--once` mode errors propagate; in the loop they are recorded and retried next tick.
   */
  async runOnce(signal?: AbortSignal): Promise<void> {
    this.status.lastRunAt = this.now();
    this.status.runs++;
    let firstError: unknown;
    for (const target of this.config.targets) {
      if (signal?.aborted) break;
      const ts = this.targetStatus(target.id);
      ts.phase = 'running';
      try {
        if (target.folder) {
          await this.runFolderTarget(target, ts, signal);
          ts.phase = this.running ? 'realtime' : 'idle';
          if (ts.lastError) this.emit('info', `recovered after ${ts.lastError.repeats ?? 1} failed attempt(s): ${ts.lastError.message}`, { targetId: target.id });
          ts.lastError = undefined;
          continue;
        }
        const ctx = await this.ensureParents(target);
        if (target.timeLog) ts.timeLog = await this.syncLog(target, ctx, target.timeLog, 'timeLog', ts.timeLog, signal);
        if (target.depthLog && this.due('depthLog', ts.depthLog)) ts.depthLog = await this.syncLog(target, ctx, target.depthLog, 'depthLog', ts.depthLog, signal);
        if (target.trajectory && this.due('trajectory', ts.trajectory)) ts.trajectory = await this.syncObject(target, ctx, target.trajectory, 'trajectory', ts.trajectory);
        if (target.mudLog && this.due('mudLog', ts.mudLog)) ts.mudLog = await this.syncObject(target, ctx, target.mudLog, 'mudLog', ts.mudLog);
        if (target.objects?.types.length && this.objectsDue(target.id)) ts.objects = await this.syncOtherObjects(target, ctx, target.objects, ts.objects);
        ts.phase = this.running ? 'realtime' : 'idle';
        if (ts.lastError) this.emit('info', `recovered after ${ts.lastError.repeats ?? 1} failed attempt(s): ${ts.lastError.message}`, { targetId: target.id });
        ts.lastError = undefined;
      } catch (e) {
        ts.phase = 'error';
        const message = errorMessage(e);
        const repeats = ts.lastError?.message === message ? (ts.lastError.repeats ?? 1) + 1 : 1;
        ts.lastError = { at: this.now(), message, code: e instanceof WitsmlError ? e.code : undefined, repeats, side: this.sideOf(message, target) };
        // The same failure pass after pass is logged once, then every Nth time, so an outage does not
        // fill the event log with one line per tick.
        if (repeats === 1) this.emit('error', message, { targetId: target.id });
        else if (repeats % REPEAT_LOG_EVERY === 0) this.emit('error', `${message} (still failing after ${repeats} attempts)`, { targetId: target.id });
        else this.emit('debug', `still failing (attempt ${repeats}): ${message}`, { targetId: target.id });
        firstError ??= e;
      }
    }
    this.status.phase = this.running ? (this.status.targets.some((t) => t.phase === 'error') ? 'error' : 'realtime') : 'idle';
    for (const ts of this.status.targets) {
      const part = (label: string, o?: ObjectStatus) => (o ? `${label} +${o.rowsWrittenLastRun} rows (lag ${o.lag ?? '?'})` : undefined);
      const summary = [part('timeLog', ts.timeLog), part('depthLog', ts.depthLog), part('trajectory', ts.trajectory), part('mudLog', ts.mudLog)].filter(Boolean).join(', ');
      if (summary) this.emit('debug', `run #${this.status.runs} ${ts.phase === 'error' ? 'failed' : 'complete'}: ${summary}`, { targetId: ts.targetId });
    }
    if (firstError && !this.running) throw firstError;
  }

  // ------------------------------------------------------------------ parents

  private async ensureParents(target: ResolvedTarget): Promise<TargetContext> {
    const { source } = this.config;
    const src = this.deps.clientFor(source);
    const tgt = this.deps.clientFor(storeOf(target));
    if (!src.version) await src.connect(source.version);
    if (!tgt.version) await tgt.connect(storeOf(target).version);
    const srcVersion = src.version as WitsmlVersion;
    const tgtVersion = tgt.version as WitsmlVersion;
    if (srcVersion !== tgtVersion) this.emit('debug', `converting ${srcVersion} source documents to ${tgtVersion} for the target`, { targetId: target.id });

    const [srcWell] = await src.getWells({ uidWell: source.uidWell });
    if (!srcWell) throw new Error(`Source well ${source.uidWell} not found`);
    const [srcWb] = await src.getWellbores({ uidWell: source.uidWell, uidWellbore: source.uidWellbore });
    if (!srcWb) throw new Error(`Source wellbore ${source.uidWellbore} not found`);
    this.status.sourceWellName = srcWell.name;
    this.status.sourceWellboreName = srcWb.name;

    const tgtWellUid = target.well?.uid ?? source.uidWell;
    const tgtWellName = target.well?.name ?? srcWell.name ?? tgtWellUid;
    const tgtWbUid = target.wellbore?.uid ?? source.uidWellbore;
    const tgtWbName = target.wellbore?.name ?? srcWb.name ?? tgtWbUid;

    if ((await tgt.listObjects('well', { uidWell: tgtWellUid })).length === 0) {
      if (!target.create.well) throw new Error(`Target well ${tgtWellUid} does not exist and create.well is off`);
      const full = await src.getFromStore('well', idOnlyQuery(srcVersion, 'well', { uidWell: source.uidWell }), { returnElements: 'all' });
      await tgt.addToStore('well', this.forTarget(rewriteObjectDocument(full.xmlOut, 'well', { uid: tgtWellUid, name: tgtWellName }), 'well', tgtVersion, target.id));
      this.emit('info', `created well ${tgtWellUid} (${tgtWellName}) on target`, { targetId: target.id, write: { type: 'well', uidWell: tgtWellUid } });
    }
    if ((await tgt.listObjects('wellbore', { uidWell: tgtWellUid, uidWellbore: tgtWbUid })).length === 0) {
      if (!target.create.wellbore) throw new Error(`Target wellbore ${tgtWbUid} does not exist and create.wellbore is off`);
      const full = await src.getFromStore('wellbore', idOnlyQuery(srcVersion, 'wellbore', { uidWell: source.uidWell, uidWellbore: source.uidWellbore }), { returnElements: 'all' });
      await tgt.addToStore('wellbore', this.forTarget(rewriteObjectDocument(full.xmlOut, 'wellbore', { uidWell: tgtWellUid, uid: tgtWbUid, nameWell: tgtWellName, name: tgtWbName }), 'wellbore', tgtVersion, target.id));
      this.emit('info', `created wellbore ${tgtWbUid} (${tgtWbName}) on target`, { targetId: target.id, write: { type: 'wellbore', uidWell: tgtWellUid, uidWellbore: tgtWbUid } });
    }
    return { src, tgt, srcVersion, tgtVersion, tgtWellUid, tgtWellName, tgtWbUid, tgtWbName };
  }

  // --------------------------------------------------------------------- logs

  /** Everything a log pass or a repair needs: the source header and plan, the target log (created if absent), index kind and direction. */
  private async prepareLog(target: ResolvedTarget, ctx: TargetContext, spec: LogSyncSpec, kind: SyncObjectKind): Promise<PreparedLog> {
    const { src, tgt, tgtVersion } = ctx;
    const { source } = this.config;
    const srcIds = { uidWell: source.uidWell, uidWellbore: source.uidWellbore, uid: spec.sourceUid };

    const [srcLog] = await src.getLogHeaders(srcIds);
    if (!srcLog) throw new Error(`Source ${kind} ${spec.sourceUid} not found`);
    const ik: IndexKind = indexKind(srcLog.indexType);
    let plan = planChannels(srcLog, spec, this.deps.dictionary?.(spec.dictionary) ?? []);

    const ids: TargetLogIdentity = {
      uidWell: ctx.tgtWellUid,
      uidWellbore: ctx.tgtWbUid,
      uid: spec.targetUid ?? spec.sourceUid,
      nameWell: ctx.tgtWellName,
      nameWellbore: ctx.tgtWbName,
      name: spec.targetName ?? srcLog.name ?? spec.sourceUid,
    };

    let [tgtLog] = await tgt.getLogLimits(ids);
    if (!tgtLog) {
      if (!target.create.logs) throw new Error(`Target log ${ids.uid} does not exist and create.logs is off`);
      await tgt.addToStore('log', await this.targetHeader(ctx, srcIds, srcLog, plan, ids, target.id));
      this.emit('info', `created ${kind} ${ids.uid} (${ids.name}) with ${plan.columns.length} curves on target`, { targetId: target.id, write: { type: 'log', ...ids } });
      [tgtLog] = await tgt.getLogLimits(ids);
      if (!tgtLog) throw new Error(`Target log ${ids.uid} not readable after creation`);
    } else {
      // A town curve that already exists in another unit wins: its rows are in that unit.
      plan = reconcileWithTarget(plan, tgtLog);
      const have = new Set(tgtLog.curves.map((c) => c.mnemonic));
      const missing = plan.columns.filter((c) => !have.has(c.target));
      if (missing.length) {
        await tgt.updateInStore('log', addCurvesXml(tgtVersion, missing, ids, tgtLog.curves.length + 1));
        this.emit('info', `added ${missing.length} curve(s) to target ${kind} ${ids.uid}: ${missing.map((c) => c.target).join(', ')}`, { targetId: target.id });
      }
    }
    // Said once per job run, not on every pass: the mapping does not change between passes.
    for (const note of plan.notes) {
      const key = `${target.id}|${kind}|${note}`;
      if (this.noted.has(key)) continue;
      this.noted.add(key);
      this.emit('warn', `${kind} mapping: ${note}`, { targetId: target.id, kind });
    }

    // A log grows towards higher indices unless its header says `decreasing`; then "ahead" is lower.
    const dir: 1 | -1 = srcLog.direction === 'decreasing' ? -1 : 1;
    // Rows per write: the job's cap, bounded by what the target declares.
    const cap = rowCap(spec.batch?.maxRows ?? 5000, tgt.capabilities, plan.columns.length);
    return { srcLog, srcIds, ik, dir, plan, ids, tgtLog, cap };
  }

  private async syncLog(target: ResolvedTarget, ctx: TargetContext, spec: LogSyncSpec, kind: SyncObjectKind, prev: ObjectStatus | undefined, signal?: AbortSignal): Promise<ObjectStatus> {
    const started = Date.now();
    const st: ObjectStatus = { ...(prev ?? { rowsWrittenTotal: 0 }), rowsWrittenLastRun: 0, rowsWrittenTotal: prev?.rowsWrittenTotal ?? 0 };
    const { src, tgt, tgtVersion } = ctx;
    const { srcLog, srcIds, ik, dir, plan, ids, tgtLog, cap } = await this.prepareLog(target, ctx, spec, kind);

    // Resume from what the target actually holds. Backfill bounds only apply when the target is empty.
    const bf = kind === 'timeLog' ? this.config.backfill?.time : this.config.backfill?.depth;
    let cursor = endIndexOf(tgtLog, ik);
    if (target.writeVia === 'etp') {
      // Rows that went over ETP are confirmed by the channels' end index on that session; take whichever
      // of the two heads is further along (they agree on one store that speaks both).
      const open = await this.etpLog(target, { ids, plan, srcLog }, kind);
      const etpEnd = await open?.endIndex();
      if (etpEnd !== undefined && (cursor === undefined || dir * compareIndex(ik, etpEnd, cursor) > 0)) cursor = etpEnd;
    }
    if (cursor === undefined && bf?.from !== undefined) cursor = String(bf.from);
    const upper = bf?.to !== undefined ? String(bf.to) : undefined;
    // Halved while writes time out.
    const batch = this.batchFor(target.id, kind, cap);
    const maxRows = batch.rows;
    st.batchRows = maxRows;
    const dataMnemonics = plan.selectAll ? undefined : plan.columns.filter((c) => !c.isIndex).map((c) => c.source);

    let caughtUp = false;
    const qstate = this.qualityState(target.id, kind);
    let quality: QualityReport | undefined;
    try {
      for (let i = 0; i < 100_000 && !caughtUp && !signal?.aborted; i++) {
        const res = await src.getLogData({
          ...srcIds,
          indexType: srcLog.indexType as IndexType,
          mnemonics: dataMnemonics,
          maxReturnNodes: maxRows,
          ...(ik === 'time' ? { startDateTimeIndex: cursor, endDateTimeIndex: upper } : { startIndex: cursor, endIndex: upper }),
        });
        const outBlocks = [];
        let lastIndex: string | undefined;
        for (const block of res.log?.data ?? []) {
          const mapped = mapBlock(block, plan, srcLog.nullValue);
          const idx = mapped.mnemonics.indexOf(plan.indexTarget);
          // Range queries are inclusive at the start: drop what the target already has.
          const rows = mapped.rows.filter((r) => cursor === undefined || dir * compareIndex(ik, r[idx], cursor) > 0);
          if (rows.length) {
            outBlocks.push({ ...mapped, rows });
            lastIndex = rows[rows.length - 1][idx];
            quality = foldQuality(quality, assessRows(mapped.mnemonics, rows, idx, qstate));
          }
        }
        if (!lastIndex) {
          caughtUp = true;
          break;
        }

        const via = await this.writeRows(target, ctx, { ids, plan, srcLog }, kind, outBlocks);
        st.writeVia = via;

        // The store that took the rows confirms the head moved: its log limits over SOAP, or the
        // channels' end index over the ETP session the rows went through.
        let verifiedEnd: string | undefined;
        if (via === 'etp') verifiedEnd = await this.etpLogs.get(this.etpKey(target, { ids, plan }, kind))?.endIndex();
        else {
          const [verify] = await tgt.getLogLimits({ ...ids, includeCurveInfo: false });
          verifiedEnd = verify ? endIndexOf(verify, ik) : undefined;
        }
        if (verifiedEnd === undefined || dir * compareIndex(ik, verifiedEnd, lastIndex) < 0) {
          throw new Error(`Write not confirmed: target ${kind} end index is ${verifiedEnd ?? 'empty'} after writing up to ${lastIndex}`);
        }

        const n = outBlocks.reduce((s, b) => s + b.rows.length, 0);
        st.rowsWrittenLastRun += n;
        st.rowsWrittenTotal += n;
        st.lastTargetIndex = verifiedEnd;
        cursor = lastIndex;
        await this.deps.checkpoints.set({ jobId: this.config.id, targetId: target.id, object: kind, lastTargetIndex: verifiedEnd, lastSourceIndex: endIndexOf(srcLog, ik), rowsWrittenTotal: st.rowsWrittenTotal, updatedAt: this.now() });
        this.emit('info', `${kind}: wrote ${n} rows up to ${lastIndex}`, { targetId: target.id, rows: n, upTo: lastIndex, kind });

        // Result 2 means the store truncated to maxReturnNodes — there is more. Otherwise we have the head.
        if (!res.partial) caughtUp = true;
      }
    } catch (e) {
      // A slow link (VSAT) times out on big batches: send smaller ones from the next pass on.
      if (e instanceof TransportError && batch.rows > MIN_BATCH_ROWS) {
        batch.rows = Math.max(MIN_BATCH_ROWS, Math.floor(batch.rows / 2));
        batch.clean = 0;
        this.emit('warn', `${kind}: ${e.message}; next pass sends batches of ${batch.rows} rows`, { targetId: target.id });
      }
      throw e;
    }
    if (batch.rows < cap && ++batch.clean >= CLEAN_PASSES_TO_GROW) {
      batch.rows = Math.min(cap, batch.rows * 2);
      batch.clean = 0;
      this.emit('debug', `${kind}: batches back up to ${batch.rows} rows`, { targetId: target.id });
    }

    if (quality) {
      // Say so when the set of flagged curves changes, not on every pass (the run length grows each
      // pass while a sensor stays stuck): a stuck sensor once, and once when it recovers.
      const sig = (q: NonNullable<ObjectStatus['quality']> | undefined) => (q ? [q.mostlyNull.join(','), q.frozen.join(','), q.spiky.join(','), q.duplicateIndices ? 'dup' : ''].join('|') : '|||');
      const before = sig(st.quality);
      st.quality = qualitySummary(quality);
      const after = sig(st.quality);
      if (st.quality.issues.length && after !== before) this.emit('warn', `${kind}: data quality: ${st.quality.issues.join('; ')}`, { targetId: target.id, quality: st.quality });
      else if (!st.quality.issues.length && before !== '|||') this.emit('info', `${kind}: data quality back to normal`, { targetId: target.id });
    }

    st.lastSourceIndex = endIndexOf(srcLog, ik);
    st.lastTargetIndex = cursor;
    const lag = lagBetween(ik, st.lastSourceIndex, st.lastTargetIndex);
    st.lag = lag === undefined ? undefined : dir * lag;

    if (this.gapScanDue(st) && !signal?.aborted) {
      await this.scanGaps(target, ctx, kind, srcLog, srcIds, plan, ids, ik, dir, maxRows, st);
    }

    st.lastSyncAt = this.now();
    st.lastRunMs = Date.now() - started;
    return st;
  }

  // ---------------------------------------------------------------- gap scan

  /**
   * Index values present on `client` for the log over [from, to], keyed by their numeric value.
   * Stores omit rows whose requested data channels are all null (an index-only request returns
   * nothing), so the audit asks for the same channel set the job replicates — both sides then
   * drop exactly the same rows and the comparison stays sound.
   */
  private async indexSet(
    client: WitsmlClient,
    ids: { uidWell: string; uidWellbore: string; uid: string },
    indexType: string | undefined,
    indexMnemonic: string,
    dataMnemonics: string[] | undefined,
    ik: IndexKind,
    from: string,
    to: string,
    pageSize: number,
  ): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    let start = from;
    for (let page = 0; page < 100_000; page++) {
      const res = await client.getLogData({
        ...ids,
        indexType: indexType as IndexType,
        mnemonics: dataMnemonics,
        maxReturnNodes: pageSize,
        ...(ik === 'time' ? { startDateTimeIndex: start, endDateTimeIndex: to } : { startIndex: start, endIndex: to }),
      });
      let last: string | undefined;
      for (const block of res.log?.data ?? []) {
        const col = block.mnemonics.indexOf(indexMnemonic);
        if (col < 0) continue;
        for (const row of block.rows) {
          out.set(indexKey(ik, row[col]), row[col]);
          last = row[col];
        }
      }
      // Result 2: the store truncated the window. Carry on from the last row (the inclusive start comes
      // back once more; the map dedupes it). Without this a capped reply would look like a gap.
      if (!res.partial || last === undefined || last === start) break;
      start = last;
    }
    return out;
  }

  /**
   * Audits a window behind the target head: every index on the source must exist on the target.
   * Missing runs are re-fetched from the source, written and verified — the same contract as the
   * tail-follow path, applied to the past. Rows the target has that the source does not are counted
   * and reported, never removed.
   */
  private async scanGaps(
    target: ResolvedTarget,
    ctx: TargetContext,
    kind: SyncObjectKind,
    srcLog: Log,
    srcIds: { uidWell: string; uidWellbore: string; uid: string },
    plan: ReturnType<typeof planChannels>,
    ids: TargetLogIdentity,
    ik: IndexKind,
    dir: 1 | -1,
    pageSize: number,
    st: ObjectStatus,
    window?: { from: string; to?: string },
  ): Promise<{ from: string; to: string; found: number; filled: number; extra: number } | undefined> {
    const { src, tgt, srcVersion, tgtVersion } = ctx;
    const [tgtLim] = await tgt.getLogLimits({ ...ids, includeCurveInfo: false });
    const to = window?.to ?? (tgtLim ? endIndexOf(tgtLim, ik) : undefined);
    if (!to) return undefined;
    const gs = this.config.gapScan;
    // "Behind the head" is lower for an increasing log and higher for a decreasing one.
    const from = window?.from ?? indexBefore(ik, to, dir * (ik === 'time' ? parseDuration(gs.lookbackTime) : gs.lookbackDepth));

    const dataMnemonics = plan.selectAll ? undefined : plan.columns.filter((c) => !c.isIndex).map((c) => c.source);
    const targetMnemonics = plan.selectAll ? undefined : plan.columns.filter((c) => !c.isIndex).map((c) => c.target);
    const source = await this.indexSet(src, srcIds, srcLog.indexType, plan.indexSource, dataMnemonics, ik, from, to, pageSize);
    const present = await this.indexSet(tgt, ids, srcLog.indexType, plan.indexTarget, targetMnemonics, ik, from, to, pageSize);
    st.lastGapScanAt = this.now();

    // What town has that the rig no longer has: deleted or re-indexed on the rig, or added in town.
    const extra = [...present.keys()].filter((k) => !source.has(k));
    st.extraOnTarget = extra.length;
    if (extra.length) {
      const sample = extra.slice(0, 3).map((k) => present.get(k));
      this.emit('warn', `${kind}: ${extra.length} row(s) on the target between ${from} and ${to} are not on the source (deleted or re-indexed on the rig?); left in place, e.g. ${sample.join(', ')}`, { targetId: target.id, extraOnTarget: extra.length });
    }

    // Group missing source indices into runs bounded by indices the target does have.
    const spans: Array<{ from: string; to: string; keys: number[] }> = [];
    let current: { from: string; to: string; keys: number[] } | undefined;
    for (const [key, raw] of [...source.entries()].sort((a, b) => a[0] - b[0])) {
      if (present.has(key)) {
        current = undefined;
        continue;
      }
      if (!current) spans.push((current = { from: raw, to: raw, keys: [] }));
      current.to = raw;
      current.keys.push(key);
    }
    const missing = spans.reduce((n, s) => n + s.keys.length, 0);
    if (missing === 0) {
      this.emit('debug', `${kind}: gap scan clean over ${source.size} rows back to ${from}`, { targetId: target.id });
      return { from, to, found: 0, filled: 0, extra: extra.length };
    }
    st.gapsFound = (st.gapsFound ?? 0) + missing;
    this.emit('warn', `${kind}: gap scan found ${missing} missing row(s) in ${spans.length} span(s) behind ${to}`, { targetId: target.id, spans: spans.map((s) => `${s.from}..${s.to}`) });

    let filled = 0;
    for (const span of spans) {
      const res = await src.getLogData({
        ...srcIds,
        indexType: srcLog.indexType as IndexType,
        mnemonics: dataMnemonics,
        ...(ik === 'time' ? { startDateTimeIndex: span.from, endDateTimeIndex: span.to } : { startIndex: span.from, endIndex: span.to }),
      });
      const want = new Set(span.keys);
      const blocks = (res.log?.data ?? [])
        .map((b) => mapBlock(b, plan, srcLog.nullValue))
        .map((b) => {
          const idx = b.mnemonics.indexOf(plan.indexTarget);
          return { ...b, rows: b.rows.filter((r) => want.has(indexKey(ik, r[idx]))) };
        })
        .filter((b) => b.rows.length > 0);
      const n = blocks.reduce((s, b) => s + b.rows.length, 0);
      if (n === 0) continue;
      await this.writeRows(target, ctx, { ids, plan, srcLog }, kind, blocks);
      const after = await this.indexSet(tgt, ids, srcLog.indexType, plan.indexTarget, targetMnemonics, ik, span.from, span.to, pageSize);
      const still = span.keys.filter((k) => !after.has(k));
      if (still.length) throw new Error(`Gap fill not confirmed: ${still.length} of ${span.keys.length} rows in ${span.from}..${span.to} still missing on target`);
      st.gapsFilled = (st.gapsFilled ?? 0) + n;
      st.rowsWrittenTotal += n;
      st.rowsWrittenLastRun += n;
      filled += n;
      this.emit('info', `${kind}: filled ${n} row(s) ${span.from}..${span.to}`, { targetId: target.id, rows: n, upTo: span.to, kind, fill: true });
    }
    return { from, to, found: missing, filled, extra: extra.length };
  }

  // ------------------------------------------------------------------ repair

  /**
   * Repairs one target object while the job is stopped (see RepairRequest). Logs: `resend` pushes
   * every source row in the window again, then the window is audited like a gap scan; `replace`
   * deletes the target log so the next pass rebuilds it. Whole objects: the checkpoint is forgotten
   * (and for `replace` the target object deleted) and the object sent again now.
   */
  async repair(req: RepairRequest): Promise<RepairResult> {
    if (this.running) throw new Error('Stop the job before repairing a target');
    const target = this.config.targets.find((t) => t.id === req.targetId);
    if (!target) throw new Error(`No target ${req.targetId} in job ${this.config.id}`);
    const result: RepairResult = { targetId: target.id, kind: req.kind, mode: req.mode, rowsSent: 0, gapsFound: 0, gapsFilled: 0, extraOnTarget: 0, replaced: false, notes: [] };
    if (target.folder) return this.repairFolder(target, req, result);
    const ctx = await this.ensureParents(target);
    const ts = this.targetStatus(target.id);
    this.emit('info', `repair ${req.mode} ${req.kind}${req.from ? ` from ${req.from}` : ''}${req.to ? ` to ${req.to}` : ''} requested`, { targetId: target.id });

    if (req.kind === 'timeLog' || req.kind === 'depthLog') {
      const spec = target[req.kind];
      if (!spec) throw new Error(`Target ${target.id} does not replicate a ${req.kind}`);
      const kind = req.kind;
      const st: ObjectStatus = { ...(ts[kind] ?? { rowsWrittenTotal: 0 }), rowsWrittenLastRun: 0, rowsWrittenTotal: ts[kind]?.rowsWrittenTotal ?? 0 };
      const p = await this.prepareLog(target, ctx, spec, kind);
      if (req.mode === 'replace') {
        await ctx.tgt.deleteFromStore('log', idOnlyQuery(ctx.tgtVersion, 'log', p.ids));
        await this.deps.checkpoints.delete(this.config.id, target.id, kind);
        ts[kind] = undefined;
        result.replaced = true;
        result.notes.push(`target ${kind} ${p.ids.uid} deleted; the next pass recreates it and refills it from the beginning${this.config.backfill ? ' (or the job\'s backfill start)' : ''}`);
        this.emit('warn', `${kind}: target log ${p.ids.uid} deleted for a rebuild`, { targetId: target.id, deleted: { type: 'log', ...p.ids } });
        return result;
      }
      const head = endIndexOf(p.tgtLog, p.ik);
      if (!head) throw new Error(`Target ${kind} ${p.ids.uid} is empty; run the job instead of a repair`);
      const gs = this.config.gapScan;
      const from = req.from ?? indexBefore(p.ik, head, p.dir * (p.ik === 'time' ? parseDuration(gs.lookbackTime) : gs.lookbackDepth));
      const to = req.to ?? head;
      if (req.mode === 'resend') result.rowsSent = await this.resendRange(target, ctx, p, kind, from, to, st);
      const scan = await this.scanGaps(target, ctx, kind, p.srcLog, p.srcIds, p.plan, p.ids, p.ik, p.dir, p.cap, st, { from, to });
      if (scan) {
        result.window = { from: scan.from, to: scan.to };
        result.gapsFound = scan.found;
        result.gapsFilled = scan.filled;
        result.extraOnTarget = scan.extra;
      }
      st.lastSyncAt = this.now();
      ts[kind] = st;
    } else if (req.kind === 'objects') {
      if (!target.objects?.types.length) throw new Error(`Target ${target.id} replicates no other objects`);
      for (const cp of this.deps.checkpoints.list(this.config.id)) {
        if (cp.targetId === target.id && cp.object.startsWith('obj:')) await this.deps.checkpoints.delete(this.config.id, target.id, cp.object);
      }
      if (req.mode === 'replace') result.notes.push('objects are re-sent in place (UpdateInStore); they are not deleted first');
      const before = Object.values(ts.objects ?? {}).reduce((n, o) => n + o.written, 0);
      ts.objects = await this.syncOtherObjects(target, ctx, target.objects, ts.objects);
      result.rowsSent = Object.values(ts.objects).reduce((n, o) => n + o.written, 0) - before;
    } else {
      const kind = req.kind;
      const spec = target[kind];
      if (!spec) throw new Error(`Target ${target.id} does not replicate a ${kind}`);
      const ids = { uidWell: ctx.tgtWellUid, uidWellbore: ctx.tgtWbUid, uid: spec.targetUid ?? spec.sourceUid };
      if (req.mode === 'replace' && (await ctx.tgt.listObjects(kind, ids)).length) {
        await ctx.tgt.deleteFromStore(kind, idOnlyQuery(ctx.tgtVersion, kind, ids));
        result.replaced = true;
        this.emit('warn', `${kind}: target ${ids.uid} deleted for a rebuild`, { targetId: target.id, deleted: { type: kind, ...ids } });
      }
      await this.deps.checkpoints.delete(this.config.id, target.id, kind);
      ts[kind] = await this.syncObject(target, ctx, spec, kind, undefined);
      result.rowsSent = ts[kind]?.rowsWrittenLastRun ?? 0;
    }
    this.emit('info', `repair ${req.mode} ${req.kind} done: ${result.rowsSent} sent, ${result.gapsFound} gap row(s) found, ${result.gapsFilled} filled, ${result.extraOnTarget} extra on target`, { targetId: target.id });
    return result;
  }

  /** Sends every source row in [from, to] again, page by page (UpdateInStore upserts). Returns the rows sent. */
  private async resendRange(target: ResolvedTarget, ctx: TargetContext, p: PreparedLog, kind: SyncObjectKind, from: string, to: string, st: ObjectStatus): Promise<number> {
    const { src, tgt, tgtVersion } = ctx;
    const dataMnemonics = p.plan.selectAll ? undefined : p.plan.columns.filter((c) => !c.isIndex).map((c) => c.source);
    let start: string | undefined = from;
    let sent = 0;
    const seen = new Set<number>();
    for (let page = 0; page < 100_000 && start !== undefined; page++) {
      const res = await src.getLogData({
        ...p.srcIds,
        indexType: p.srcLog.indexType as IndexType,
        mnemonics: dataMnemonics,
        maxReturnNodes: p.cap,
        ...(p.ik === 'time' ? { startDateTimeIndex: start, endDateTimeIndex: to } : { startIndex: start, endIndex: to }),
      });
      const blocks = [];
      let last: string | undefined;
      for (const block of res.log?.data ?? []) {
        const mapped = mapBlock(block, p.plan, p.srcLog.nullValue);
        const idx = mapped.mnemonics.indexOf(p.plan.indexTarget);
        // The inclusive start brings the previous page's last row back once: skip what was sent already.
        const rows = mapped.rows.filter((r) => !seen.has(indexKey(p.ik, r[idx])));
        for (const r of rows) seen.add(indexKey(p.ik, r[idx]));
        if (rows.length) {
          blocks.push({ ...mapped, rows });
          last = rows[rows.length - 1][idx];
        }
      }
      if (!last) break;
      await this.writeRows(target, ctx, p, kind, blocks);
      const n = blocks.reduce((s, b) => s + b.rows.length, 0);
      sent += n;
      st.rowsWrittenTotal += n;
      st.rowsWrittenLastRun += n;
      this.emit('info', `${kind}: re-sent ${n} rows up to ${last}`, { targetId: target.id, rows: n, upTo: last, kind, resend: true });
      start = res.partial ? last : undefined;
    }
    return sent;
  }

  // ------------------------------------------------------------ whole objects

  /**
   * Trajectory / mudLog: copied whole. The source document is fetched with
   * returnElements=all, re-identified for the target, and sent only when its change fingerprint
   * (dTimLastChange, else a hash) differs from what we last wrote. UpdateInStore upserts recurring
   * elements by uid, so stations added on the rig appear in town; stations deleted on the rig do not
   * disappear in town (a deliberate choice — deletion is a human decision, not a sync side effect).
   */
  private async syncObject(target: ResolvedTarget, ctx: TargetContext, spec: ObjectSyncSpec, kind: 'trajectory' | 'mudLog', prev: ObjectStatus | undefined): Promise<ObjectStatus> {
    const started = Date.now();
    const st: ObjectStatus = { ...(prev ?? { rowsWrittenTotal: 0 }), rowsWrittenLastRun: 0, rowsWrittenTotal: prev?.rowsWrittenTotal ?? 0 };
    const { src, tgt, srcVersion, tgtVersion } = ctx;
    const { source } = this.config;
    const srcIds = { uidWell: source.uidWell, uidWellbore: source.uidWellbore, uid: spec.sourceUid };

    const full = await src.getFromStore(kind, idOnlyQuery(srcVersion, kind, srcIds), { returnElements: 'all' });
    const parsed = kind === 'trajectory' ? parseTrajectories(full.xmlOut)[0] : parseMudLogs(full.xmlOut)[0];
    if (!parsed) throw new Error(`Source ${kind} ${spec.sourceUid} not found`);
    const changed = parsed.commonData?.dTimLastChange ?? fingerprint(full.xmlOut);
    const count = 'stations' in parsed ? parsed.stations.length : parsed.intervals.length;

    const ids = { uidWell: ctx.tgtWellUid, uidWellbore: ctx.tgtWbUid, uid: spec.targetUid ?? spec.sourceUid };
    const exists = (await tgt.listObjects(kind, ids)).length > 0;
    if (exists && st.lastTargetIndex === changed) {
      st.lastSourceIndex = changed;
      st.lag = 0;
      st.lastSyncAt = this.now();
      st.lastRunMs = Date.now() - started;
      return st;
    }

    const rewritten = rewriteObjectDocument(full.xmlOut, kind, {
      uidWell: ids.uidWell,
      uidWellbore: ids.uidWellbore,
      uid: ids.uid,
      nameWell: ctx.tgtWellName,
      nameWellbore: ctx.tgtWbName,
      name: spec.targetName ?? parsed.name ?? ids.uid,
    });
    const xml = this.forTarget(rewritten, kind, tgtVersion, target.id);
    if (!exists) {
      if (!target.create[kind]) throw new Error(`Target ${kind} ${ids.uid} does not exist and create.${kind} is off`);
      await tgt.addToStore(kind, xml);
      this.emit('info', `created ${kind} ${ids.uid} (${spec.targetName ?? parsed.name ?? ids.uid}) with ${count} ${kind === 'trajectory' ? 'stations' : 'intervals'} on target`, { targetId: target.id, write: { type: kind, ...ids }, rows: count, kind });
    } else {
      await tgt.updateInStore(kind, xml);
      this.emit('info', `updated ${kind} ${ids.uid} on target (${count} ${kind === 'trajectory' ? 'stations' : 'intervals'}, source changed ${changed})`, { targetId: target.id, rows: count, kind });
      if (kind === 'trajectory' && target.propagateDeletes && 'stations' in parsed) await this.removeDeletedStations(target, ctx, ids, parsed.stations.map((s) => s.uid).filter((u): u is string => Boolean(u)));
    }
    if ((await tgt.listObjects(kind, ids)).length === 0) throw new Error(`Write not confirmed: target ${kind} ${ids.uid} missing after write`);

    st.rowsWrittenLastRun = count;
    st.rowsWrittenTotal += count;
    st.lastSourceIndex = changed;
    st.lastTargetIndex = changed;
    st.lag = 0;
    st.lastSyncAt = this.now();
    st.lastRunMs = Date.now() - started;
    await this.deps.checkpoints.set({ jobId: this.config.id, targetId: target.id, object: kind, lastTargetIndex: changed, lastSourceIndex: changed, rowsWrittenTotal: st.rowsWrittenTotal, updatedAt: this.now() });
    return st;
  }

  /**
   * With propagateDeletes: stations the target trajectory has that the source no longer has are
   * removed (a 1.4.1.1 partial delete names the station uids). An UpdateInStore cannot remove them.
   */
  private async removeDeletedStations(target: ResolvedTarget, ctx: TargetContext, ids: { uidWell: string; uidWellbore: string; uid: string }, sourceUids: string[]): Promise<void> {
    if (ctx.tgtVersion !== '1.4.1.1') {
      this.emit('warn', `trajectory: station deletions are not carried to a ${ctx.tgtVersion} target`, { targetId: target.id });
      return;
    }
    const full = await ctx.tgt.getFromStore('trajectory', idOnlyQuery(ctx.tgtVersion, 'trajectory', ids), { returnElements: 'all' });
    const onTarget = parseTrajectories(full.xmlOut)[0]?.stations.map((s) => s.uid).filter((u): u is string => Boolean(u)) ?? [];
    const keep = new Set(sourceUids);
    const gone = onTarget.filter((u) => !keep.has(u));
    if (!gone.length) return;
    const xml =
      `<trajectorys xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><trajectory uidWell="${ids.uidWell}" uidWellbore="${ids.uidWellbore}" uid="${ids.uid}">` +
      gone.map((u) => `<trajectoryStation uid="${u}"/>`).join('') +
      `</trajectory></trajectorys>`;
    await ctx.tgt.deleteFromStore('trajectory', xml);
    this.emit('warn', `trajectory: removed ${gone.length} station(s) deleted on the rig: ${gone.slice(0, 5).join(', ')}${gone.length > 5 ? '…' : ''}`, { targetId: target.id, deleted: { type: 'trajectoryStation', ...ids, stations: gone } });
  }

  // ------------------------------------------------------------ folder target

  /** `<folder>/<well uid>/<wellbore uid>`: the target's own uids when it renames them, else the source's. */
  private folderDir(target: ResolvedTarget): string {
    const { source } = this.config;
    return join(target.folder?.path ?? '', safeName(target.well?.uid ?? source.uidWell), safeName(target.wellbore?.uid ?? source.uidWellbore));
  }

  /** One pass for a folder target: only the source store is read; rows and documents go to files. */
  private async runFolderTarget(target: ResolvedTarget, ts: SyncTargetStatus, signal?: AbortSignal): Promise<void> {
    const { source } = this.config;
    const src = this.deps.clientFor(source);
    if (!src.version) await src.connect(source.version);
    const [srcWell] = await src.getWells({ uidWell: source.uidWell });
    if (!srcWell) throw new Error(`Source well ${source.uidWell} not found`);
    const [srcWb] = await src.getWellbores({ uidWell: source.uidWell, uidWellbore: source.uidWellbore });
    if (!srcWb) throw new Error(`Source wellbore ${source.uidWellbore} not found`);
    this.status.sourceWellName = srcWell.name;
    this.status.sourceWellboreName = srcWb.name;
    const names = { well: target.well?.name ?? srcWell.name ?? source.uidWell, wellbore: target.wellbore?.name ?? srcWb.name ?? source.uidWellbore };

    if (target.timeLog) ts.timeLog = await this.syncLogToFolder(target, src, names, target.timeLog, 'timeLog', ts.timeLog, signal);
    if (target.depthLog && this.due('depthLog', ts.depthLog)) ts.depthLog = await this.syncLogToFolder(target, src, names, target.depthLog, 'depthLog', ts.depthLog, signal);
    if (target.trajectory && this.due('trajectory', ts.trajectory)) ts.trajectory = await this.syncObjectToFolder(target, src, target.trajectory, 'trajectory', ts.trajectory);
    if (target.mudLog && this.due('mudLog', ts.mudLog)) ts.mudLog = await this.syncObjectToFolder(target, src, target.mudLog, 'mudLog', ts.mudLog);
    if (target.objects?.types.length && this.objectsDue(target.id)) ts.objects = await this.syncOtherObjectsToFolder(target, src, target.objects, ts.objects);
  }

  private folderLog(target: ResolvedTarget, spec: LogSyncSpec, srcLog: Log, ik: IndexKind, names?: { well: string; wellbore: string }, plan?: ChannelPlan): FolderLogWriter {
    const folder = target.folder;
    if (!folder) throw new Error(`Target ${target.id} has no folder`);
    return new FolderLogWriter({
      dir: this.folderDir(target),
      base: safeName(spec.targetUid ?? spec.sourceUid),
      format: folder.format ?? 'csv',
      rollDaily: (folder.roll ?? 'day') === 'day',
      isTime: ik === 'time',
      meta: {
        well: names?.well,
        wellbore: names?.wellbore,
        uwi: target.well?.uid ?? this.config.source.uidWell,
        wellboreUid: target.wellbore?.uid ?? this.config.source.uidWellbore,
        logUid: spec.targetUid ?? spec.sourceUid,
        logName: srcLog.name,
        indexType: srcLog.indexType,
        serviceCompany: srcLog.serviceCompany,
        direction: srcLog.direction,
        curves: Object.fromEntries((plan?.columns ?? []).map((c) => [c.target, { description: c.description, typeLogData: c.typeLogData, classWitsml: c.classWitsml }])),
      },
    });
  }

  /**
   * A log into files: resume from the last row on disk (or the checkpoint, when the files were moved
   * away), pull source rows in batches, map and convert them as for a store, append, confirm the row
   * is on disk, checkpoint. Rows the rig back-inserts behind the head are not picked up: a file is
   * only ever appended to.
   */
  private async syncLogToFolder(target: ResolvedTarget, src: WitsmlClient, names: { well: string; wellbore: string }, spec: LogSyncSpec, kind: SyncObjectKind, prev: ObjectStatus | undefined, signal?: AbortSignal): Promise<ObjectStatus> {
    const started = Date.now();
    const st: ObjectStatus = { ...(prev ?? { rowsWrittenTotal: 0 }), rowsWrittenLastRun: 0, rowsWrittenTotal: prev?.rowsWrittenTotal ?? 0, writeVia: 'file' };
    const { source } = this.config;
    const srcIds = { uidWell: source.uidWell, uidWellbore: source.uidWellbore, uid: spec.sourceUid };
    const [srcLog] = await src.getLogHeaders(srcIds);
    if (!srcLog) throw new Error(`Source ${kind} ${spec.sourceUid} not found`);
    const ik: IndexKind = indexKind(srcLog.indexType);
    const dir: 1 | -1 = srcLog.direction === 'decreasing' ? -1 : 1;
    const plan = planChannels(srcLog, spec, this.deps.dictionary?.(spec.dictionary) ?? []);
    for (const note of plan.notes) {
      const key = `${target.id}|${kind}|${note}`;
      if (this.noted.has(key)) continue;
      this.noted.add(key);
      this.emit('warn', `${kind} mapping: ${note}`, { targetId: target.id, kind });
    }
    const writer = this.folderLog(target, spec, srcLog, ik, names, plan);

    const bf = kind === 'timeLog' ? this.config.backfill?.time : this.config.backfill?.depth;
    let cursor = await writer.head();
    // Files moved to an archive leave the folder empty: the checkpoint then says where to carry on.
    const cp = this.deps.checkpoints.get(this.config.id, target.id, kind)?.lastTargetIndex;
    if (cp !== undefined && (cursor === undefined || dir * compareIndex(ik, cp, cursor) > 0)) cursor = cp;
    if (cursor === undefined && bf?.from !== undefined) cursor = String(bf.from);
    const upper = bf?.to !== undefined ? String(bf.to) : undefined;
    const batch = this.batchFor(target.id, kind, Math.max(1, spec.batch?.maxRows ?? 5000));
    st.batchRows = batch.rows;
    const dataMnemonics = plan.selectAll ? undefined : plan.columns.filter((c) => !c.isIndex).map((c) => c.source);

    try {
      for (let i = 0; i < 100_000 && !signal?.aborted; i++) {
        const res = await src.getLogData({
          ...srcIds,
          indexType: srcLog.indexType as IndexType,
          mnemonics: dataMnemonics,
          maxReturnNodes: batch.rows,
          ...(ik === 'time' ? { startDateTimeIndex: cursor, endDateTimeIndex: upper } : { startIndex: cursor, endIndex: upper }),
        });
        let n = 0;
        let lastIndex: string | undefined;
        let file: string | undefined;
        for (const block of res.log?.data ?? []) {
          const mapped = mapBlock(block, plan, srcLog.nullValue);
          const idx = mapped.mnemonics.indexOf(plan.indexTarget);
          const rows = mapped.rows.filter((r) => cursor === undefined || dir * compareIndex(ik, r[idx], cursor) > 0);
          if (!rows.length) continue;
          file = (await writer.append(mapped.mnemonics, mapped.units, rows, idx)).pop() ?? file;
          lastIndex = rows[rows.length - 1][idx];
          n += rows.length;
        }
        if (!lastIndex) break;
        const onDisk = await writer.head();
        if (onDisk === undefined || compareIndex(ik, onDisk, lastIndex) !== 0) throw new Error(`Write not confirmed: the last row in ${file ?? target.folder?.path} is ${onDisk ?? 'missing'} after writing up to ${lastIndex}`);

        st.rowsWrittenLastRun += n;
        st.rowsWrittenTotal += n;
        st.lastTargetIndex = lastIndex;
        st.lastFile = file;
        cursor = lastIndex;
        await this.deps.checkpoints.set({ jobId: this.config.id, targetId: target.id, object: kind, lastTargetIndex: lastIndex, lastSourceIndex: endIndexOf(srcLog, ik), rowsWrittenTotal: st.rowsWrittenTotal, updatedAt: this.now() });
        this.emit('info', `${kind}: wrote ${n} rows up to ${lastIndex} to ${file ? basename(file) : 'the folder'}`, { targetId: target.id, rows: n, upTo: lastIndex, kind, file });
        if (!res.partial) break;
      }
    } catch (e) {
      if (e instanceof TransportError && batch.rows > MIN_BATCH_ROWS) {
        batch.rows = Math.max(MIN_BATCH_ROWS, Math.floor(batch.rows / 2));
        batch.clean = 0;
        this.emit('warn', `${kind}: ${e.message}; next pass reads batches of ${batch.rows} rows`, { targetId: target.id });
      }
      throw e;
    }

    st.lastSourceIndex = endIndexOf(srcLog, ik);
    st.lastTargetIndex = cursor;
    const lag = lagBetween(ik, st.lastSourceIndex, st.lastTargetIndex);
    st.lag = lag === undefined ? undefined : dir * lag;
    st.lastSyncAt = this.now();
    st.lastRunMs = Date.now() - started;
    return st;
  }

  /** Trajectory / mudLog as a document in the folder, rewritten when the source changed. */
  private async syncObjectToFolder(target: ResolvedTarget, src: WitsmlClient, spec: ObjectSyncSpec, kind: 'trajectory' | 'mudLog', prev: ObjectStatus | undefined): Promise<ObjectStatus> {
    const started = Date.now();
    const st: ObjectStatus = { ...(prev ?? { rowsWrittenTotal: 0 }), rowsWrittenLastRun: 0, rowsWrittenTotal: prev?.rowsWrittenTotal ?? 0, writeVia: 'file' };
    const { source } = this.config;
    const full = await src.getFromStore(kind, idOnlyQuery(src.version as WitsmlVersion, kind, { uidWell: source.uidWell, uidWellbore: source.uidWellbore, uid: spec.sourceUid }), { returnElements: 'all' });
    const parsed = kind === 'trajectory' ? parseTrajectories(full.xmlOut)[0] : parseMudLogs(full.xmlOut)[0];
    if (!parsed) throw new Error(`Source ${kind} ${spec.sourceUid} not found`);
    const changed = parsed.commonData?.dTimLastChange ?? fingerprint(full.xmlOut);
    const count = 'stations' in parsed ? parsed.stations.length : parsed.intervals.length;
    const dir = this.folderDir(target);
    const uid = spec.targetUid ?? spec.sourceUid;
    if (st.lastTargetIndex !== changed || !existsSync(objectFilePath(dir, kind, uid))) {
      const file = writeObjectFile(dir, kind, uid, full.xmlOut);
      st.rowsWrittenLastRun = count;
      st.rowsWrittenTotal += count;
      st.lastFile = file;
      await this.deps.checkpoints.set({ jobId: this.config.id, targetId: target.id, object: kind, lastTargetIndex: changed, lastSourceIndex: changed, rowsWrittenTotal: st.rowsWrittenTotal, updatedAt: this.now() });
      this.emit('info', `${kind}: wrote ${basename(file)} (${count} ${kind === 'trajectory' ? 'stations' : 'intervals'}, source changed ${changed})`, { targetId: target.id, rows: count, kind, file });
    }
    st.lastSourceIndex = changed;
    st.lastTargetIndex = changed;
    st.lag = 0;
    st.lastSyncAt = this.now();
    st.lastRunMs = Date.now() - started;
    return st;
  }

  /** Every object of the listed types as a document in the folder, rewritten when it changed. Files of objects deleted on the rig stay. */
  private async syncOtherObjectsToFolder(target: ResolvedTarget, src: WitsmlClient, spec: OtherObjectsSpec, prev: SyncTargetStatus['objects']): Promise<NonNullable<SyncTargetStatus['objects']>> {
    const { source } = this.config;
    const dir = this.folderDir(target);
    const out: NonNullable<SyncTargetStatus['objects']> = { ...(prev ?? {}) };
    for (const type of spec.types) {
      let refs: Array<{ uid: string; name?: string }>;
      try {
        refs = await src.listObjects(type, { uidWell: source.uidWell, uidWellbore: source.uidWellbore });
      } catch (e) {
        this.emit('debug', `${type}: not listed by the source store (${errorMessage(e)})`, { targetId: target.id });
        out[type] = { count: 0, written: prev?.[type]?.written ?? 0, lastSyncAt: this.now() };
        continue;
      }
      let written = prev?.[type]?.written ?? 0;
      for (const ref of refs) {
        const key = `obj:${type}:${ref.uid}` as const;
        const full = await src.getFromStore(type, idOnlyQuery(src.version as WitsmlVersion, type, { uidWell: source.uidWell, uidWellbore: source.uidWellbore, uid: ref.uid }), { returnElements: 'all' });
        const changed = /<dTimLastChange>([^<]+)<\/dTimLastChange>/.exec(full.xmlOut)?.[1] ?? fingerprint(full.xmlOut);
        const cp = this.deps.checkpoints.get(this.config.id, target.id, key);
        if (cp?.lastTargetIndex === changed && existsSync(objectFilePath(dir, type, ref.uid))) continue;
        const file = writeObjectFile(dir, type, ref.uid, full.xmlOut);
        written++;
        await this.deps.checkpoints.set({ jobId: this.config.id, targetId: target.id, object: key, lastTargetIndex: changed, lastSourceIndex: changed, rowsWrittenTotal: (cp?.rowsWrittenTotal ?? 0) + 1, updatedAt: this.now() });
        this.emit('info', `${type} ${ref.uid}: wrote ${basename(file)}`, { targetId: target.id, rows: 1, kind: 'objects', type, file });
      }
      out[type] = { count: refs.length, written, lastSyncAt: this.now() };
    }
    this.objectsSyncedAt.set(target.id, Date.now());
    return out;
  }

  /**
   * Repairs on a folder target. There is nothing to audit against (files are only appended to), so
   * for logs only `replace` applies: the log's files are deleted and the next pass writes them again
   * from the beginning. Whole objects are written again now.
   */
  private async repairFolder(target: ResolvedTarget, req: RepairRequest, result: RepairResult): Promise<RepairResult> {
    const ts = this.targetStatus(target.id);
    const src = this.deps.clientFor(this.config.source);
    if (!src.version) await src.connect(this.config.source.version);
    if (req.kind === 'timeLog' || req.kind === 'depthLog') {
      const spec = target[req.kind];
      if (!spec) throw new Error(`Target ${target.id} does not replicate a ${req.kind}`);
      if (req.mode !== 'replace') throw new Error('A folder target is only appended to, so there is nothing to rescan or re-send; use replace to delete the log\'s files and write them again from the beginning');
      const [srcLog] = await src.getLogHeaders({ uidWell: this.config.source.uidWell, uidWellbore: this.config.source.uidWellbore, uid: spec.sourceUid });
      if (!srcLog) throw new Error(`Source ${req.kind} ${spec.sourceUid} not found`);
      const removed = this.folderLog(target, spec, srcLog, indexKind(srcLog.indexType)).remove();
      await this.deps.checkpoints.delete(this.config.id, target.id, req.kind);
      ts[req.kind] = undefined;
      result.replaced = true;
      result.notes.push(`${removed} file(s) of ${req.kind} ${spec.targetUid ?? spec.sourceUid} deleted from ${this.folderDir(target)}; the next pass writes them again from the beginning${this.config.backfill ? ' (or the job\'s backfill start)' : ''}`);
      this.emit('warn', `${req.kind}: ${removed} file(s) deleted for a rebuild`, { targetId: target.id });
      return result;
    }
    if (req.kind === 'objects') {
      if (!target.objects?.types.length) throw new Error(`Target ${target.id} replicates no other objects`);
      for (const cp of this.deps.checkpoints.list(this.config.id)) {
        if (cp.targetId === target.id && cp.object.startsWith('obj:')) await this.deps.checkpoints.delete(this.config.id, target.id, cp.object);
      }
      const before = Object.values(ts.objects ?? {}).reduce((n, o) => n + o.written, 0);
      ts.objects = await this.syncOtherObjectsToFolder(target, src, target.objects, ts.objects);
      result.rowsSent = Object.values(ts.objects).reduce((n, o) => n + o.written, 0) - before;
      return result;
    }
    const spec = target[req.kind];
    if (!spec) throw new Error(`Target ${target.id} does not replicate a ${req.kind}`);
    await this.deps.checkpoints.delete(this.config.id, target.id, req.kind);
    ts[req.kind] = await this.syncObjectToFolder(target, src, spec, req.kind, undefined);
    result.rowsSent = ts[req.kind]?.rowsWrittenLastRun ?? 0;
    return result;
  }

  // ------------------------------------------------------------------ helpers

  /**
   * Target log header: the source's own header document re-identified and re-mapped, converted to the
   * target version. Falls back to a minimal header built from the parsed log when the source cannot
   * serve returnElements=header-only.
   */
  private async targetHeader(ctx: TargetContext, srcIds: { uidWell: string; uidWellbore: string; uid: string }, srcLog: Log, plan: ChannelPlan, ids: TargetLogIdentity, targetId: string): Promise<string> {
    try {
      const hdr = await ctx.src.getFromStore('log', idOnlyQuery(ctx.srcVersion, 'log', srcIds), { returnElements: 'header-only' });
      return this.forTarget(targetLogHeaderFromSource(hdr.xmlOut, plan, ids), 'log', ctx.tgtVersion, targetId);
    } catch (e) {
      this.emit('debug', `source header document unavailable (${(e as Error).message}); creating a minimal header`, { targetId });
      return targetLogHeaderXml(ctx.tgtVersion, srcLog, plan, ids);
    }
  }

  /** Converts a whole-object document to the target's schema version, reporting anything dropped. */
  private forTarget(xml: string, type: string, to: WitsmlVersion, targetId: string): string {
    const r = convertDocument(xml, type, to);
    for (const i of r.issues) {
      if (i.level === 'warning') this.emit('warn', `${r.from} → ${r.to}: ${i.path}: ${i.message}`, { targetId });
    }
    return r.xml;
  }

  /** Per-kind cadence: the loop ticks at the time-log interval; slower kinds run when their own interval has elapsed. */
  private readonly objectsSyncedAt = new Map<string, number>();

  private objectsDue(targetId: string): boolean {
    const last = this.objectsSyncedAt.get(targetId);
    return !this.running || last === undefined || Date.now() - last >= this.config.intervals.objects;
  }

  /**
   * Every object of the listed types in the source wellbore, copied whole and re-sent only when it
   * changed (dTimLastChange, else a hash of the document), per object. New rig objects — a message, a
   * BHA run, the next ops report — appear in town on the next pass. Deletions are not propagated.
   */
  private async syncOtherObjects(target: ResolvedTarget, ctx: TargetContext, spec: OtherObjectsSpec, prev: SyncTargetStatus['objects']): Promise<NonNullable<SyncTargetStatus['objects']>> {
    const { src, tgt, srcVersion, tgtVersion } = ctx;
    const { source } = this.config;
    const out: NonNullable<SyncTargetStatus['objects']> = { ...(prev ?? {}) };
    for (const type of spec.types) {
      let refs: Array<{ uid: string; name?: string }>;
      try {
        refs = await src.listObjects(type, { uidWell: source.uidWell, uidWellbore: source.uidWellbore });
      } catch (e) {
        this.emit('debug', `${type}: not listed by the source store (${errorMessage(e)})`, { targetId: target.id });
        out[type] = { count: 0, written: prev?.[type]?.written ?? 0, lastSyncAt: this.now() };
        continue;
      }
      const onTarget = new Set((await tgt.listObjects(type, { uidWell: ctx.tgtWellUid, uidWellbore: ctx.tgtWbUid }).catch(() => [])).map((r) => r.uid));
      let written = prev?.[type]?.written ?? 0;
      for (const ref of refs) {
        const key = `obj:${type}:${ref.uid}` as const;
        const full = await src.getFromStore(type, idOnlyQuery(srcVersion, type, { uidWell: source.uidWell, uidWellbore: source.uidWellbore, uid: ref.uid }), { returnElements: 'all' });
        const changed = /<dTimLastChange>([^<]+)<\/dTimLastChange>/.exec(full.xmlOut)?.[1] ?? fingerprint(full.xmlOut);
        const exists = onTarget.has(ref.uid);
        const cp = this.deps.checkpoints.get(this.config.id, target.id, key);
        if (exists && cp?.lastTargetIndex === changed) continue;
        if (!exists && !target.create.objects) continue;
        const ids = { uidWell: ctx.tgtWellUid, uidWellbore: ctx.tgtWbUid, uid: ref.uid };
        const xml = this.forTarget(rewriteObjectDocument(full.xmlOut, type, { ...ids, nameWell: ctx.tgtWellName, nameWellbore: ctx.tgtWbName }), type, tgtVersion, target.id);
        if (exists) {
          await tgt.updateInStore(type, xml);
          this.emit('info', `updated ${type} ${ref.uid} on target (source changed ${changed})`, { targetId: target.id });
        } else {
          await tgt.addToStore(type, xml);
          this.emit('info', `created ${type} ${ref.uid}${ref.name ? ` (${ref.name})` : ''} on target`, { targetId: target.id, write: { type, ...ids } });
        }
        written++;
        await this.deps.checkpoints.set({ jobId: this.config.id, targetId: target.id, object: key, lastTargetIndex: changed, lastSourceIndex: changed, rowsWrittenTotal: (cp?.rowsWrittenTotal ?? 0) + 1, updatedAt: this.now() });
        this.emit('debug', `${type} ${ref.uid} counted for delivery`, { targetId: target.id, rows: 1, kind: 'objects', type });
      }
      // With propagateDeletes: objects this job wrote (a checkpoint says so) that vanished on the rig go too.
      if (target.propagateDeletes) {
        const onSource = new Set(refs.map((r) => r.uid));
        for (const uid of onTarget) {
          const key = `obj:${type}:${uid}` as const;
          if (onSource.has(uid) || !this.deps.checkpoints.get(this.config.id, target.id, key)) continue;
          const ids = { uidWell: ctx.tgtWellUid, uidWellbore: ctx.tgtWbUid, uid };
          await tgt.deleteFromStore(type, idOnlyQuery(tgtVersion, type, ids));
          await this.deps.checkpoints.delete(this.config.id, target.id, key);
          this.emit('warn', `${type} ${uid} deleted on target: it no longer exists on the rig`, { targetId: target.id, deleted: { type, ...ids } });
        }
      }
      out[type] = { count: refs.length, written, lastSyncAt: this.now() };
    }
    this.objectsSyncedAt.set(target.id, Date.now());
    return out;
  }

  /** Time-based by default (the first pass always audits); `everyRuns`, when set, counts passes instead. */
  private gapScanDue(st: ObjectStatus): boolean {
    const gs = this.config.gapScan;
    if (!gs.enabled) return false;
    if (gs.everyRuns !== undefined) return (this.status.runs - 1) % gs.everyRuns === 0;
    if (!st.lastGapScanAt) return true;
    return (this.deps.now?.() ?? new Date()).getTime() - Date.parse(st.lastGapScanAt) >= gs.everySeconds * 1000;
  }

  private readonly qualityStates = new Map<string, QualityState>();

  private qualityState(targetId: string, kind: SyncObjectKind): QualityState {
    const key = `${targetId}|${kind}`;
    let s = this.qualityStates.get(key);
    if (!s) this.qualityStates.set(key, (s = newQualityState()));
    return s;
  }

  private batchFor(targetId: string, kind: SyncObjectKind, cap: number): { rows: number; clean: number } {
    const key = `${targetId}|${kind}`;
    let b = this.batches.get(key);
    if (!b) this.batches.set(key, (b = { rows: cap, clean: 0 }));
    if (b.rows > cap) b.rows = cap;
    return b;
  }

  private due(kind: 'depthLog' | 'trajectory' | 'mudLog', st: ObjectStatus | undefined): boolean {
    if (!this.running || !st?.lastSyncAt) return true;
    return Date.now() - Date.parse(st.lastSyncAt) >= this.config.intervals[kind];
  }

  /** Which store a failure message names: transport and HTTP errors carry the URL they could not reach. */
  private sideOf(message: string, target: ResolvedTarget): 'source' | 'target' | 'unknown' {
    const urlOf = (ref: StoreRef) => {
      try {
        return this.deps.clientFor(ref).url;
      } catch {
        return undefined;
      }
    };
    const t = target.store ? urlOf(target.store) : target.folder?.path;
    const s = urlOf(this.config.source);
    if (t && message.includes(t)) return 'target';
    if (s && message.includes(s)) return 'source';
    if (/^(Source|Target) /.test(message)) return message.startsWith('Source') ? 'source' : 'target';
    return 'unknown';
  }

  private targetStatus(targetId: string): SyncTargetStatus {
    let ts = this.status.targets.find((t) => t.targetId === targetId);
    if (!ts) {
      ts = { targetId, phase: 'idle' };
      this.status.targets.push(ts);
    }
    return ts;
  }

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private emit(level: SyncEvent['level'], message: string, data?: Record<string, unknown>): void {
    const { targetId, ...rest } = data ?? {};
    const event: SyncEvent = { at: this.now(), jobId: this.config.id, targetId: targetId as string | undefined, level, message, data: Object.keys(rest).length ? rest : undefined };
    this.events.push(event);
    if (this.events.length > 1000) this.events.splice(0, this.events.length - 1000);
    this.deps.onEvent?.(event);
  }
}

/**
 * The most rows one write may carry: the job's cap, bounded by what the target store declares for
 * UpdateInStore on logs (maxDataNodes rows, maxDataPoints cells). A store that caps at 1,000 rows
 * would otherwise reject every 5,000-row batch for ever.
 */
export function rowCap(jobMax: number, caps: ServerCapabilities | undefined, columns: number): number {
  const limits = caps?.functions?.find((f) => f.name === 'WMLS_UpdateInStore')?.dataObjects.find((d) => d.name === 'log');
  let cap = jobMax;
  if (limits?.maxDataNodes) cap = Math.min(cap, limits.maxDataNodes);
  if (limits?.maxDataPoints) cap = Math.min(cap, Math.floor(limits.maxDataPoints / Math.max(1, columns)));
  return Math.max(1, cap);
}

export type { Log };
