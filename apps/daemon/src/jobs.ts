import { analyseLog, compareLogs, offsetLog, pruneEmptyCurves, spliceLogs, trimLog, type AnalyseRequest, type CompareRequest, type OffsetRequest, type PruneCurvesRequest, type QaqcOperation, type SpliceRequest, type TrimRequest } from '@openwitsml/sync-engine';
import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WitsmlClient, type LogDataBlock } from '@openwitsml/core';
import { nodeTransport } from '@openwitsml/core/node';
import {
  applyJobDefaults,
  copyObjects,
  isInlineStore,
  SyncJobRunner,
  type CheckpointStore,
  previewMapping,
  type CopyReport,
  type CopyRequest,
  type DictionaryEntry,
  type LogSyncSpec,
  type MappingPreview,
  type RepairRequest,
  type RepairResult,
  type StoreRef,
  type SyncCheckpoint,
  type SyncEvent,
  type SyncJobConfig,
  type SyncJobStatus,
} from '@openwitsml/sync-engine';
import type { AuditOrigin, StateDb } from '@openwitsml/state';
import { createHash } from 'node:crypto';
import type { ConnectionStore } from './connections.js';
import type { EtpHub } from './etp.js';
import { isSealed, type SecretBox } from './secrets.js';
import { resolveTemplates, targetKeys } from './templates.js';

/** `POST /sync/preview`: the job as the editor holds it (saved or not), and which of its logs to dry-run. */
export interface MappingPreviewRequest {
  job: Omit<SyncJobConfig, 'id'> & { id?: string };
  kind: 'timeLog' | 'depthLog';
  /** Newest source rows to show mapped; default 5, at most 50. */
  rows?: number;
}

export interface JobView {
  config: SyncJobConfig;
  running: boolean;
  status?: SyncJobStatus;
}

export interface StoredDictionary {
  id: string;
  name: string;
  version: number;
  entries: DictionaryEntry[];
  updatedAt?: string;
  updatedBy?: string;
}

/** How often jobs that follow the rig's active well look for a newer one. */
const FOLLOW_EVERY_MS = 5 * 60_000;

const sourceKey = (cfg: SyncJobConfig) => `${isInlineStore(cfg.source) ? cfg.source.url : cfg.source.connectionId}|${cfg.source.uidWell}|${cfg.source.uidWellbore}`;

type Logger = (level: 'debug' | 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void;

/** Who asked for a change, for the audit trail. */
export interface Requester {
  actor?: string;
  origin: AuditOrigin;
}

/**
 * Owns sync job definitions, their runners and checkpoints (all in the state database). Sync events
 * (debug excluded) are kept there too, and every object a job or a copy creates on a target is
 * written to the audit trail.
 */
export class JobManager {
  private jobs: SyncJobConfig[] = [];
  private readonly runners = new Map<string, SyncJobRunner>();
  private readonly inlineClients = new Map<string, WitsmlClient>();
  private readonly checkpoints: CheckpointStore;
  private etp?: EtpHub;
  /** Per running job: ends its ETP subscriptions. */
  private readonly etpStops = new Map<string, Array<() => void>>();

  constructor(
    private readonly state: StateDb,
    private readonly connections: ConnectionStore,
    private readonly box: SecretBox,
    private readonly log: Logger,
  ) {
    this.checkpoints = state.checkpointStore();
    this.load();
  }

  list(): JobView[] {
    return this.jobs.map((j) => this.view(j));
  }

  get(id: string): JobView | undefined {
    const j = this.jobs.find((x) => x.id === id);
    return j && this.view(j);
  }

  create(input: Omit<SyncJobConfig, 'id'> & { id?: string }, who?: Requester): JobView {
    const cfg: SyncJobConfig = { ...input, id: input.id || randomUUID() };
    if (this.jobs.some((j) => j.id === cfg.id)) throw badRequest(`Job ${cfg.id} already exists`);
    this.validate(cfg);
    this.jobs.push(cfg);
    this.save();
    this.auditJob('job.create', cfg, who);
    return this.view(cfg);
  }

  async update(id: string, input: Omit<SyncJobConfig, 'id'>, who?: Requester): Promise<JobView | undefined> {
    const idx = this.jobs.findIndex((j) => j.id === id);
    if (idx < 0) return undefined;
    const cfg: SyncJobConfig = keepPasswords({ ...input, id }, this.jobs[idx]);
    this.validate(cfg);
    const wasRunning = this.runners.get(id)?.isRunning ?? false;
    await this.stop(id);
    this.runners.delete(id);
    this.jobs[idx] = cfg;
    this.save();
    this.auditJob('job.update', cfg, who);
    if (wasRunning) await this.start(id);
    return this.view(cfg);
  }

  async remove(id: string, who?: Requester): Promise<boolean> {
    const cfg = this.jobs.find((j) => j.id === id);
    if (!cfg) return false;
    await this.stop(id);
    this.runners.delete(id);
    this.jobs = this.jobs.filter((j) => j.id !== id);
    this.save();
    this.state.deleteCheckpoints(id);
    this.auditJob('job.delete', cfg, who);
    return true;
  }

  /**
   * With an ETP hub, a running job whose source connection has an ETP URL subscribes to its source
   * logs and starts a pass as soon as the store pushes new data, instead of waiting for the poll
   * interval. Polling stays on underneath, so a dropped ETP session only costs latency.
   */
  attachEtp(hub: EtpHub): void {
    this.etp = hub;
  }

  private async watchSource(cfg: SyncJobConfig): Promise<void> {
    if (!this.etp || isInlineStore(cfg.source) || !this.etp.urlOf(cfg.source.connectionId)) return;
    const connectionId = cfg.source.connectionId;
    const uids = [...new Set(cfg.targets.flatMap((t) => [t.timeLog?.sourceUid, t.depthLog?.sourceUid]).filter((u): u is string => Boolean(u)))];
    const stops: Array<() => void> = [];
    for (const uid of uids) {
      try {
        const { stop } = await this.etp.follow(connectionId, { uidWell: cfg.source.uidWell, uidWellbore: cfg.source.uidWellbore, uid }, () => this.runners.get(cfg.id)?.poke());
        stops.push(stop);
      } catch (e) {
        this.log('warn', `sync job ${cfg.name}: ETP push unavailable for ${uid} (${(e as Error).message}); polling only`, { jobId: cfg.id });
      }
    }
    if (stops.length) {
      this.etpStops.set(cfg.id, stops);
      this.recordEvent(cfg, { at: new Date().toISOString(), jobId: cfg.id, level: 'info', message: `ETP push active for ${stops.length} source log(s): passes start as soon as the rig store gets data` });
    }
  }

  private unwatchSource(id: string): void {
    for (const stop of this.etpStops.get(id) ?? []) stop();
    this.etpStops.delete(id);
  }

  async start(id: string, who?: Requester): Promise<JobView | undefined> {
    const cfg = this.jobs.find((j) => j.id === id);
    if (!cfg) return undefined;
    this.runner(cfg).start();
    void this.watchSource(cfg);
    if (who) this.auditJob('job.start', cfg, who);
    return this.view(cfg);
  }

  async stop(id: string, who?: Requester): Promise<JobView | undefined> {
    const cfg = this.jobs.find((j) => j.id === id);
    if (!cfg) return undefined;
    this.unwatchSource(id);
    await this.runners.get(id)?.stop();
    if (who) this.auditJob('job.stop', cfg, who);
    return this.view(cfg);
  }

  /** One catch-up pass, awaited — handy for the UI's "Run now" and for tests. */
  async runOnce(id: string): Promise<JobView | undefined> {
    const cfg = this.jobs.find((j) => j.id === id);
    if (!cfg) return undefined;
    const runner = this.runner(cfg);
    if (runner.isRunning) throw badRequest('Job is running continuously; stop it before running once');
    await runner.runOnce();
    return this.view(cfg);
  }

  /** Live events of a running job (debug included), else the stored history. */
  events(id: string, limit = 200): SyncEvent[] {
    const ev = this.runners.get(id)?.events;
    return ev?.length ? ev.slice(-limit) : this.state.events({ jobId: id, limit });
  }

  checkpointsFor(id: string): SyncCheckpoint[] {
    return this.checkpoints.list(id);
  }

  startEnabled(): void {
    for (const cfg of this.jobs) {
      if (cfg.enabled) {
        this.log('info', `auto-starting sync job ${cfg.name}`, { jobId: cfg.id });
        this.runner(cfg).start();
        void this.watchSource(cfg);
      }
    }
    this.followTimer = setInterval(() => void this.followActiveWells(), FOLLOW_EVERY_MS);
    this.followTimer.unref();
    void this.followActiveWells();
  }

  private followTimer?: NodeJS.Timeout;

  /**
   * Jobs with `source.followActiveWell`: look for a newer active wellbore on the rig store (the next
   * well, a sidetrack) and move the job to it, with its first time log, depth log, trajectory and mud
   * log. Exposed for tests and `POST /jobs/:id/follow`.
   */
  async followActiveWells(onlyId?: string): Promise<Array<{ jobId: string; moved: boolean; to?: string; reason?: string }>> {
    const out: Array<{ jobId: string; moved: boolean; to?: string; reason?: string }> = [];
    for (const cfg of this.jobs) {
      if (!cfg.source.followActiveWell || (onlyId && cfg.id !== onlyId)) continue;
      try {
        const src = this.clientFor(cfg.source);
        if (!src.version) await src.connect(cfg.source.version);
        const wells = await src.getWells({ activeOnly: true });
        const candidates: Array<{ well: string; wellbore: string; created: number }> = [];
        for (const w of wells) {
          for (const wb of await src.getWellbores({ uidWell: w.uid })) {
            if (wb.statusWellbore && wb.statusWellbore !== 'active') continue;
            candidates.push({ well: w.uid, wellbore: wb.uid, created: Date.parse(wb.commonData?.dTimCreation ?? '') || 0 });
          }
        }
        if (!candidates.length) {
          out.push({ jobId: cfg.id, moved: false, reason: 'no active well on the rig store' });
          continue;
        }
        candidates.sort((a, b) => b.created - a.created);
        const next = candidates[0];
        if (next.well === cfg.source.uidWell && next.wellbore === cfg.source.uidWellbore) {
          out.push({ jobId: cfg.id, moved: false, reason: 'already on the active well' });
          continue;
        }
        const logs = await src.getLogHeaders({ uidWell: next.well, uidWellbore: next.wellbore });
        const time = logs.find((l) => l.indexType === 'date time');
        const depth = logs.find((l) => l.indexType && l.indexType !== 'date time');
        const [traj] = await src.listObjects('trajectory', { uidWell: next.well, uidWellbore: next.wellbore }).catch(() => []);
        const [mud] = await src.listObjects('mudLog', { uidWell: next.well, uidWellbore: next.wellbore }).catch(() => []);
        const moved: SyncJobConfig = {
          ...cfg,
          source: { ...cfg.source, uidWell: next.well, uidWellbore: next.wellbore },
          targets: cfg.targets.map((t) => ({
            ...t,
            timeLog: t.timeLog ? (time ? { ...t.timeLog, sourceUid: time.uid } : undefined) : undefined,
            depthLog: t.depthLog ? (depth ? { ...t.depthLog, sourceUid: depth.uid } : undefined) : undefined,
            trajectory: t.trajectory ? (traj ? { ...t.trajectory, sourceUid: traj.uid } : undefined) : undefined,
            mudLog: t.mudLog ? (mud ? { ...t.mudLog, sourceUid: mud.uid } : undefined) : undefined,
          })),
        };
        const { id: _id, ...body } = moved;
        await this.update(cfg.id, body, { origin: 'sync', actor: 'follow-active-well' });
        this.state.audit({ origin: 'sync', actor: 'follow-active-well', action: 'job.follow', ok: true, message: `sync job "${cfg.name}" moved from ${cfg.source.uidWell}/${cfg.source.uidWellbore} to the rig's active well ${next.well}/${next.wellbore} (time log ${time?.uid ?? 'none'}, depth log ${depth?.uid ?? 'none'})`, uidWell: next.well, uidWellbore: next.wellbore });
        this.recordEvent(moved, { at: new Date().toISOString(), jobId: cfg.id, level: 'warn', message: `moved to the rig's active well ${next.well}/${next.wellbore}` });
        out.push({ jobId: cfg.id, moved: true, to: `${next.well}/${next.wellbore}` });
      } catch (e) {
        this.log('warn', `sync job ${cfg.name}: could not check the rig's active well: ${(e as Error).message}`, { jobId: cfg.id });
        out.push({ jobId: cfg.id, moved: false, reason: (e as Error).message });
      }
    }
    return out;
  }

  async shutdown(): Promise<void> {
    clearInterval(this.followTimer);
    for (const id of [...this.etpStops.keys()]) this.unwatchSource(id);
    await Promise.all([...this.runners.values()].map((r) => r.stop()));
  }

  /**
   * Mnemonic dictionaries: `company` (the default every log opts into with useDictionary) and any
   * number of named ones (an operator's standard, say) that a log picks with `dictionary: <id>`.
   * Each save bumps the version and keeps the previous version, so a bad edit can be looked up.
   */
  dictionary(id = 'company'): DictionaryEntry[] {
    return this.state.records<StoredDictionary>('dictionary').find((d) => d.id === id)?.entries ?? [];
  }

  dictionaries(): Array<Omit<StoredDictionary, 'entries'> & { entries: number }> {
    const all = this.state.records<StoredDictionary>('dictionary');
    if (!all.some((d) => d.id === 'company')) all.unshift({ id: 'company', name: 'Company dictionary', version: 0, entries: [] });
    // Records written before dictionaries were named carry only entries.
    return all.map((d) => ({ ...d, name: d.name ?? (d.id === 'company' ? 'Company dictionary' : d.id), version: d.version ?? 0, entries: d.entries.length }));
  }

  dictionaryVersions(id: string): Array<{ version: number; updatedAt?: string; updatedBy?: string; entries: number }> {
    return this.state
      .records<StoredDictionary>('dictionaryHistory')
      .filter((d) => d.id === id)
      .map((d) => ({ version: d.version, updatedAt: d.updatedAt, updatedBy: d.updatedBy, entries: d.entries.length }));
  }

  saveDictionary(entries: DictionaryEntry[], who?: Requester, id = 'company', name?: string): DictionaryEntry[] {
    if (!Array.isArray(entries)) throw badRequest('entries must be a list');
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw badRequest('dictionary id: letters, digits, . _ -');
    const clean: DictionaryEntry[] = [];
    const seen = new Map<string, string>();
    for (const e of entries) {
      const mnemonic = String(e?.mnemonic ?? '').trim();
      if (!mnemonic) continue;
      if (seen.has(mnemonic.toLowerCase())) throw badRequest(`${mnemonic} appears twice in the dictionary`);
      seen.set(mnemonic.toLowerCase(), mnemonic);
      const aliases = (e.aliases ?? []).map((a) => String(a).trim()).filter(Boolean);
      for (const a of aliases) {
        const owner = seen.get(a.toLowerCase());
        if (owner && owner !== mnemonic) throw badRequest(`alias ${a} of ${mnemonic} is already the mnemonic or an alias of ${owner}`);
        seen.set(a.toLowerCase(), mnemonic);
      }
      clean.push({ mnemonic, aliases, unit: e.unit?.trim() || undefined, description: e.description?.trim() || undefined });
    }
    const prev = this.state.records<StoredDictionary>('dictionary').find((d) => d.id === id);
    const version = (prev?.version ?? 0) + 1;
    const next: StoredDictionary = { id, name: name?.trim() || prev?.name || (id === 'company' ? 'Company dictionary' : id), version, entries: clean, updatedAt: new Date().toISOString(), updatedBy: who?.actor };
    if (prev) this.state.putRecord('dictionaryHistory', `${id}@${prev.version}`, prev);
    this.state.putRecord('dictionary', id, next);
    // What changed, for the audit trail.
    const before = new Map((prev?.entries ?? []).map((e) => [e.mnemonic, e]));
    const after = new Map(clean.map((e) => [e.mnemonic, e]));
    const added = [...after.keys()].filter((m) => !before.has(m));
    const removed = [...before.keys()].filter((m) => !after.has(m));
    const changed = [...after.keys()].filter((m) => before.has(m) && JSON.stringify(before.get(m)) !== JSON.stringify(after.get(m)));
    const brief = (xs: string[]) => (xs.length > 8 ? `${xs.slice(0, 8).join(', ')} +${xs.length - 8}` : xs.join(', '));
    this.state.audit({ actor: who?.actor, origin: who?.origin ?? 'api', action: 'dictionary.update', ok: true, message: `${id} v${version}: ${clean.length} mnemonic(s); added ${added.length}${added.length ? ` (${brief(added)})` : ''}, removed ${removed.length}${removed.length ? ` (${brief(removed)})` : ''}, changed ${changed.length}${changed.length ? ` (${brief(changed)})` : ''}` });
    return clean;
  }

  deleteDictionary(id: string, who?: Requester): boolean {
    if (id === 'company') throw badRequest('the company dictionary cannot be deleted; empty it instead');
    const users = this.jobs.filter((j) => j.targets.some((t) => [t.timeLog, t.depthLog].some((l) => l?.dictionary === id)));
    if (users.length) throw badRequest(`dictionary ${id} is used by job(s) ${users.map((j) => j.name).join(', ')}`);
    const ok = this.state.deleteRecord('dictionary', id);
    if (ok) this.state.audit({ actor: who?.actor, origin: who?.origin ?? 'api', action: 'dictionary.delete', ok: true, message: id });
    return ok;
  }

  // ------------------------------------------------------------------ internals

  private view(cfg: SyncJobConfig): JobView {
    const r = this.runners.get(cfg.id);
    return { config: mapStores(cfg, redactRef), running: r?.isRunning ?? false, status: r?.status };
  }

  private validate(cfg: SyncJobConfig): void {
    try {
      const resolved = applyJobDefaults(cfg);
      for (const ref of [resolved.source, ...resolved.targets.flatMap((t) => (t.store ? [t.store] : []))]) this.checkRef(ref);
      for (const t of resolved.targets) {
        if (t.folder && !isAbsolute(t.folder.path)) throw new Error(`Target "${t.id}": the folder must be a full path (C:\\Data\\witsml or \\\\server\\share\\witsml), not "${t.folder.path}"`);
      }
    } catch (e) {
      throw badRequest((e as Error).message);
    }
    // Two jobs with different sources must not write the same well to the same town store: in a
    // multi-rig town, two rigs' EDRs both calling their well "WELL-1" would overwrite each other.
    const mine = targetKeys(cfg, this.rigName(cfg));
    for (const other of this.jobs) {
      if (other.id === cfg.id) continue;
      const sameSource = sourceKey(other) === sourceKey(cfg);
      if (sameSource) continue;
      for (const k of targetKeys(other, this.rigName(other))) {
        const clash = mine.find((m) => m.store === k.store && m.uidWell === k.uidWell && m.uidWellbore === k.uidWellbore);
        if (clash) throw badRequest(`Target "${clash.targetId}" would write well ${k.uidWell}/${k.uidWellbore} to the same store as job "${other.name}", which copies a different source well there. Give this target its own well uid (templates: {uid}-{rig}).`);
      }
    }
  }

  private rigName(cfg: SyncJobConfig): string | undefined {
    return isInlineStore(cfg.source) ? undefined : this.connections.get(cfg.source.connectionId)?.name;
  }

  /** A repair on one target (see RepairRequest). A running job is stopped for it and started again after. */
  async repair(id: string, req: RepairRequest, who?: Requester): Promise<RepairResult | undefined> {
    const cfg = this.jobs.find((j) => j.id === id);
    if (!cfg) return undefined;
    if (!req?.targetId || !req.kind || !['rescan', 'resend', 'replace'].includes(req.mode)) throw badRequest('repair needs targetId, kind and mode (rescan | resend | replace)');
    const wasRunning = this.runners.get(id)?.isRunning ?? false;
    if (wasRunning) await this.stop(id);
    try {
      const result = await this.runner(cfg).repair(req);
      this.state.audit({ actor: who?.actor, origin: who?.origin ?? 'api', action: 'job.repair', ok: true, message: `sync job "${cfg.name}": ${req.mode} ${req.kind} on target ${req.targetId}${req.from ? ` from ${req.from}` : ''}: ${result.rowsSent} sent, ${result.gapsFilled} filled${result.replaced ? ', target replaced' : ''}`, uidWell: cfg.source.uidWell, uidWellbore: cfg.source.uidWellbore });
      return result;
    } catch (e) {
      this.state.audit({ actor: who?.actor, origin: who?.origin ?? 'api', action: 'job.repair', ok: false, message: `sync job "${cfg.name}": ${req.mode} ${req.kind} on target ${req.targetId} failed: ${(e as Error).message}` });
      throw e;
    } finally {
      if (wasRunning) await this.start(id);
    }
  }

  /** Forgets checkpoints: all of a job, one target's, or one object's. The next pass resumes from the target's own end index anyway. */
  async forgetCheckpoints(id: string, targetId?: string, object?: string, who?: Requester): Promise<number> {
    const cfg = this.jobs.find((j) => j.id === id);
    if (!cfg) throw Object.assign(new Error(`No job ${id}`), { statusCode: 404 });
    const victims = this.checkpoints.list(id).filter((c) => (!targetId || c.targetId === targetId) && (!object || c.object === object));
    for (const c of victims) await this.checkpoints.delete(id, c.targetId, c.object);
    this.state.audit({ actor: who?.actor, origin: who?.origin ?? 'api', action: 'job.checkpoints.delete', ok: true, message: `sync job "${cfg.name}": ${victims.length} checkpoint(s) forgotten${targetId ? ` (target ${targetId}${object ? `, ${object}` : ''})` : ''}` });
    return victims.length;
  }

  delivery(f: { jobId?: string; targetId?: string; from?: string; to?: string }): ReturnType<StateDb['delivery']> {
    return this.state.delivery(f);
  }

  /**
   * Dry run of one log's channel mapping as the Sync editor has it (saved or not): the plan, its notes,
   * the curves the town log already has (and their units, which win), and a few of the newest rig rows
   * next to what town would get. Reads both stores, writes nothing.
   */
  async previewMapping(req: MappingPreviewRequest): Promise<MappingPreview & { target?: { uid: string; exists: boolean; unchecked?: string } }> {
    const job = req?.job;
    const spec: LogSyncSpec | undefined = job?.targets?.[0]?.[req.kind];
    if (!job || !spec?.sourceUid) throw badRequest(`job with a ${req?.kind ?? 'timeLog | depthLog'} spec is required`);
    this.checkRef(job.source);
    const resolved = resolveTemplates({ ...job, id: job.id ?? 'preview' }, this.rigName({ ...job, id: job.id ?? 'preview' }));
    const target = resolved.targets[0];
    const rspec = target[req.kind] as LogSyncSpec;
    const src = this.clientFor(resolved.source);
    if (!src.version) await src.connect(resolved.source.version);
    const srcIds = { uidWell: resolved.source.uidWell, uidWellbore: resolved.source.uidWellbore, uid: rspec.sourceUid };
    const [srcLog] = await src.getLogHeaders(srcIds);
    if (!srcLog) throw badRequest(`Source log ${rspec.sourceUid} not found`);
    const n = Math.min(Math.max(1, req.rows ?? 5), 50);
    let sample: LogDataBlock | undefined;
    try {
      const latest = await src.getLogData({ ...srcIds, indexType: srcLog.indexType as never, requestLatestValues: n, maxReturnNodes: n });
      sample = latest.log?.data?.[0];
    } catch {
      // A store that rejects requestLatestValues: the first rows will do.
      const first = await src.getLogData({ ...srcIds, indexType: srcLog.indexType as never, maxReturnNodes: n }).catch(() => undefined);
      sample = first?.log?.data?.[0];
    }
    if (sample && sample.rows.length > n) sample = { ...sample, rows: sample.rows.slice(-n) };

    const tgtUid = rspec.targetUid ?? rspec.sourceUid;
    const out: MappingPreview & { target?: { uid: string; exists: boolean; unchecked?: string } } = { columns: [], notes: [] };
    let tgtLog: { uid: string; curves: Array<{ mnemonic: string; unit?: string }> } | undefined;
    try {
      // A folder has no log to compare with: the mapping is all there is to show.
      if (!target.store) throw new Error(`files in ${target.folder?.path ?? 'a folder'} take the mapping as it is`);
      this.checkRef(target.store);
      const tgt = this.clientFor(target.store);
      if (!tgt.version) await tgt.connect(target.store.version);
      [tgtLog] = await tgt.getLogLimits({ uidWell: target.well?.uid ?? resolved.source.uidWell, uidWellbore: target.wellbore?.uid ?? resolved.source.uidWellbore, uid: tgtUid });
      out.target = { uid: tgtUid, exists: Boolean(tgtLog) };
    } catch (e) {
      out.target = { uid: tgtUid, exists: false, unchecked: (e as Error).message };
    }
    Object.assign(out, previewMapping(srcLog, rspec, this.dictionary(rspec.dictionary), sample, tgtLog));
    return out;
  }

  /** One-shot bulk copy between two stores (M4). Runs outside the job list; nothing is persisted. */
  async copy(req: CopyRequest, who?: Requester): Promise<CopyReport> {
    if (!req?.source || !req?.target || !req.uidWell) throw Object.assign(new Error('source, target and uidWell are required'), { statusCode: 400 });
    this.checkRef(req.source);
    this.checkRef(req.target);
    const target = this.describe(req.target);
    const from = this.describe(req.source).store;
    return copyObjects(req, {
      clientFor: this.clientFor,
      onItem: (i) => {
        if (req.dryRun || i.status === 'planned' || i.action === 'skip' || i.action === 'unchanged') return;
        const tWell = req.well?.uid ?? req.uidWell;
        const ids =
          i.type === 'well' ? { uidWell: i.targetUid } : i.type === 'wellbore' ? { uidWell: tWell, uidWellbore: i.targetUid } : { uidWell: tWell, uidWellbore: req.wellbore?.uid ?? i.uidWellbore, uid: i.targetUid };
        const source = i.type === 'well' ? i.uid : `${i.uidWellbore ?? ''}/${i.uid}`;
        this.state.audit({
          actor: who?.actor,
          origin: 'copy',
          action: i.action === 'create' ? 'add' : 'update',
          ...target,
          objectType: i.type,
          ...ids,
          ok: i.status === 'done',
          message: [`copied from ${from} ${source}`, i.message, ...(i.warnings ?? [])].filter(Boolean).join('; '),
        });
      },
    });
  }

  /**
   * The QA/QC catalogue on logs (analyse, compare, trim, offset, splice, prune-curves). The operations
   * that write are audited per log with what they changed; dry runs are not.
   */
  async qaqc(op: QaqcOperation, req: Record<string, unknown>, who?: Requester): Promise<unknown> {
    const deps = { clientFor: this.clientFor };
    const bad = (m: string) => Object.assign(new Error(m), { statusCode: 400 });
    const logOf = (v: unknown, what: string): { uidWell: string; uidWellbore: string; uid: string } => {
      const l = v as { uidWell?: string; uidWellbore?: string; uid?: string } | undefined;
      if (!l?.uidWell || !l.uidWellbore || !l.uid) throw bad(`${what} needs uidWell, uidWellbore and uid`);
      return { uidWell: l.uidWell, uidWellbore: l.uidWellbore, uid: l.uid };
    };
    const audit = (ref: StoreRef, action: string, ids: { uidWell: string; uidWellbore: string; uid: string }, ok: boolean, message: string) =>
      this.state.audit({ actor: who?.actor, origin: 'api', action, ...this.describe(ref), objectType: 'log', ...ids, ok, message });
    switch (op) {
      case 'analyse': {
        const r = req as unknown as AnalyseRequest;
        if (!r.store) throw bad('store is required');
        this.checkRef(r.store);
        return analyseLog({ ...r, log: logOf(r.log, 'log') }, deps);
      }
      case 'compare': {
        const r = req as unknown as CompareRequest;
        if (!r.a?.store || !r.b?.store) throw bad('a.store and b.store are required');
        this.checkRef(r.a.store);
        this.checkRef(r.b.store);
        return compareLogs({ ...r, a: { ...r.a, log: logOf(r.a.log, 'a.log') }, b: { ...r.b, log: logOf(r.b.log, 'b.log') } }, deps);
      }
      case 'trim': {
        const r = req as unknown as TrimRequest;
        if (!r.store || !r.keep) throw bad('store, log and keep are required');
        this.checkRef(r.store);
        const ids = logOf(r.log, 'log');
        try {
          const out = await trimLog({ ...r, log: ids }, deps);
          if (!r.dryRun && out.rowsRemoved) audit(r.store, 'qaqc.trim', ids, true, `trimmed to ${r.keep.from ?? 'start'}..${r.keep.to ?? 'end'}: ${out.rowsRemoved} row(s) removed`);
          return out;
        } catch (e) {
          if (!r.dryRun) audit(r.store, 'qaqc.trim', ids, false, (e as Error).message);
          throw e;
        }
      }
      case 'offset': {
        const r = req as unknown as OffsetRequest;
        if (!r.store || typeof r.delta !== 'number') throw bad('store, log and a numeric delta are required');
        this.checkRef(r.store);
        const ids = logOf(r.log, 'log');
        try {
          const out = await offsetLog({ ...r, log: ids }, deps);
          if (!r.dryRun && out.rows) audit(r.store, 'qaqc.offset', ids, !out.restored, `${out.rows} row(s) ${out.window.from ?? 'start'}..${out.window.to ?? 'end'} moved by ${r.delta}${out.restored ? '; FAILED, originals written back' : ''}`);
          return out;
        } catch (e) {
          if (!r.dryRun) audit(r.store, 'qaqc.offset', ids, false, (e as Error).message);
          throw e;
        }
      }
      case 'splice': {
        const r = req as unknown as SpliceRequest;
        if (!r.sources?.length || !r.target?.store) throw bad('sources and target.store are required');
        for (const src of r.sources) {
          if (!src.store) throw bad('every source needs a store');
          this.checkRef(src.store);
        }
        this.checkRef(r.target.store);
        const ids = logOf(r.target.log, 'target.log');
        try {
          const out = await spliceLogs({ ...r, sources: r.sources.map((src) => ({ ...src, log: logOf(src.log, 'source log') })), target: { ...r.target, log: { ...ids, name: r.target.log.name } } }, deps);
          if (!r.dryRun) audit(r.target.store, out.created ? 'add' : 'update', ids, true, `spliced ${out.rows} row(s) from ${out.perSource.map((p) => `${p.uid} (${p.valuesUsed} values)`).join(', ')}${out.created ? '; log created' : ''}`);
          return out;
        } catch (e) {
          if (!r.dryRun) audit(r.target.store, 'qaqc.splice', ids, false, (e as Error).message);
          throw e;
        }
      }
      case 'prune-curves': {
        const r = req as unknown as PruneCurvesRequest;
        if (!r.store) throw bad('store and log are required');
        this.checkRef(r.store);
        const ids = logOf(r.log, 'log');
        const out = await pruneEmptyCurves({ ...r, log: ids }, deps);
        if (!r.dryRun && out.removed.length) audit(r.store, 'qaqc.prune-curves', ids, true, `removed empty curve(s) ${out.removed.join(', ')}`);
        return out;
      }
      default:
        throw bad(`unknown QA/QC operation ${String(op)}`);
    }
  }

  private describeTarget(t: SyncJobConfig['targets'][number]): { store: string; storeUrl: string } {
    return t.store ? this.describe(t.store) : { store: `folder ${t.folder?.path ?? ''}`, storeUrl: t.folder?.path ?? '' };
  }

  private describe(ref: StoreRef): { store: string; storeUrl: string } {
    if (isInlineStore(ref)) return { store: ref.url, storeUrl: ref.url };
    const p = this.connections.get(ref.connectionId);
    return { store: p?.name ?? ref.connectionId, storeUrl: p?.url ?? '' };
  }

  private auditJob(action: string, cfg: SyncJobConfig, who?: Requester): void {
    this.state.audit({ actor: who?.actor, origin: who?.origin ?? 'api', action, ok: true, message: `sync job "${cfg.name}" (${cfg.id})`, uidWell: cfg.source.uidWell, uidWellbore: cfg.source.uidWellbore });
  }

  private checkRef(ref: StoreRef): void {
    if (isInlineStore(ref)) {
      if (!/^https?:\/\//i.test(ref.url)) throw new Error(`Store url must be http(s): ${ref.url}`);
    } else if (!this.connections.get(ref.connectionId)) {
      throw new Error(`Unknown connectionId ${ref.connectionId}`);
    }
  }

  private readonly clientFor = (ref: StoreRef): WitsmlClient => {
    if (!isInlineStore(ref)) {
      const p = this.connections.get(ref.connectionId);
      if (p && !p.url) throw new Error(`Connection ${p.name} has no WITSML (SOAP) URL; sync jobs need one (ETP-only stores are not sync endpoints yet)`);
      const c = this.connections.client(ref.connectionId);
      if (!c) throw new Error(`Unknown connectionId ${ref.connectionId}`);
      return c;
    }
    // The password is part of the key (hashed), so a changed password takes effect without a restart.
    const key = `${ref.url}|${ref.username ?? ''}|${ref.version ?? ''}|${createHash('sha256').update(ref.password ?? '').digest('hex').slice(0, 16)}`;
    let c = this.inlineClients.get(key);
    if (!c) {
      c = new WitsmlClient({ url: ref.url, username: ref.username, password: ref.password, insecureTls: ref.insecureTls, version: ref.version, transport: nodeTransport });
      this.inlineClients.set(key, c);
    }
    return c;
  };

  private runner(cfg: SyncJobConfig): SyncJobRunner {
    let r = this.runners.get(cfg.id);
    if (!r) {
      r = new SyncJobRunner(resolveTemplates(cfg, this.rigName(cfg)), {
        clientFor: this.clientFor,
        etpWriterFor: async (ref) => (isInlineStore(ref) || !this.etp ? undefined : this.etp.rowWriter(ref.connectionId)),
        checkpoints: this.checkpoints,
        dictionary: (dictId) => this.dictionary(dictId),
        onEvent: (e) => {
          this.log(e.level, `[sync ${cfg.name}${e.targetId ? ` → ${e.targetId}` : ''}] ${e.message}`, e.data);
          this.recordEvent(cfg, e);
        },
      });
      this.runners.set(cfg.id, r);
    }
    return r;
  }

  /**
   * Stores the event; an object the job created or deleted on a target also goes to the audit trail,
   * and every batch of rows written is added to the delivery ledger (rows per day per target per log).
   */
  private recordEvent(cfg: SyncJobConfig, e: SyncEvent): void {
    try {
      this.state.event(e);
      const t = cfg.targets.find((x) => x.id === e.targetId);
      const w = e.data?.write as { type: string; uidWell?: string; uidWellbore?: string; uid?: string } | undefined;
      if (w) {
        this.state.audit({ origin: 'sync', action: 'add', ...(t ? this.describeTarget(t) : {}), objectType: w.type, uidWell: w.uidWell, uidWellbore: w.uidWellbore, uid: w.uid, ok: true, message: `${e.message} (job "${cfg.name}")` });
      }
      const d = e.data?.deleted as { type: string; uidWell?: string; uidWellbore?: string; uid?: string } | undefined;
      if (d) {
        this.state.audit({ origin: 'sync', action: 'delete', ...(t ? this.describeTarget(t) : {}), objectType: d.type, uidWell: d.uidWell, uidWellbore: d.uidWellbore, uid: d.uid, ok: true, message: `${e.message} (job "${cfg.name}")` });
      }
      const rows = Number(e.data?.rows ?? 0);
      const kind = e.data?.kind as string | undefined;
      if (rows > 0 && kind && e.targetId) this.state.deliveryAdd({ at: e.at, jobId: cfg.id, targetId: e.targetId, object: kind, rows, upTo: e.data?.upTo as string | undefined });
    } catch (err) {
      this.log('warn', `could not store sync event: ${(err as Error).message}`);
    }
  }

  private load(): void {
    this.jobs = this.state.records<SyncJobConfig>('job');
    let plaintext = false;
    this.jobs = this.jobs.map((j) =>
      mapStores(j, (ref) => {
        if (!isInlineStore(ref) || !ref.password) return ref;
        if (!isSealed(ref.password)) {
          plaintext = true;
          return ref;
        }
        try {
          return { ...ref, password: this.box.open(ref.password) };
        } catch {
          this.log('error', `sync job ${j.name}: stored password for ${ref.url} cannot be decrypted with this data directory's key; re-enter it`, { jobId: j.id });
          const { password: _sealed, ...rest } = ref;
          return rest;
        }
      }),
    );
    if (plaintext) this.save();
  }

  private save(): void {
    const stored = this.jobs.map((j) => ({ id: j.id, value: mapStores(j, (ref) => (isInlineStore(ref) && ref.password ? { ...ref, password: this.box.seal(ref.password) } : ref)) }));
    this.state.replaceRecords('job', stored);
  }
}

/** Apply `fn` to the job's source and every target store reference. */
function mapStores(cfg: SyncJobConfig, fn: (ref: StoreRef) => StoreRef): SyncJobConfig {
  return { ...cfg, source: fn(cfg.source) as SyncJobConfig['source'], targets: cfg.targets.map((t) => (t.store ? { ...t, store: fn(t.store) } : t)) };
}

/** Inline stores in API replies carry `hasPassword` instead of the password. */
function redactRef(ref: StoreRef): StoreRef {
  if (!isInlineStore(ref) || ref.password === undefined) return ref;
  const { password, ...rest } = ref;
  return { ...rest, hasPassword: Boolean(password) } as StoreRef;
}

/** A PUT that omits an inline store's password keeps the stored one, as long as url and user are unchanged. */
function keepPasswords(next: SyncJobConfig, prev: SyncJobConfig): SyncJobConfig {
  const known = [prev.source, ...prev.targets.flatMap((t) => (t.store ? [t.store] : []))].filter(isInlineStore);
  return mapStores(next, (ref) => {
    if (!isInlineStore(ref) || ref.password !== undefined) return ref;
    const match = known.find((k) => k.url === ref.url && (k.username ?? '') === (ref.username ?? ''));
    const { hasPassword: _h, ...clean } = ref as typeof ref & { hasPassword?: boolean };
    return match?.password ? { ...clean, password: match.password } : clean;
  });
}

function badRequest(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 });
}
