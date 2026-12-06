import { convertDocument, idOnlyQuery, planUpdate, type ObjectRef, type WitsmlClient, type WitsmlVersion } from '@openwitsml/core';
import { MemoryCheckpointStore } from './checkpoints.js';
import { SyncJobRunner } from './job.js';
import type { StoreRef, SyncEvent } from './types.js';
import { rewriteObjectDocument } from './xmlrewrite.js';

/** Object types a wellbore copy walks by default (parents are always handled). */
export const COPY_TYPES = ['log', 'trajectory', 'mudLog', 'message', 'rig', 'bhaRun', 'tubular', 'wbGeometry', 'fluidsReport', 'opsReport'];

export interface CopyRequest {
  source: StoreRef;
  target: StoreRef;
  uidWell: string;
  /** Wellbores to copy; default every wellbore of the well. */
  uidWellbores?: string[];
  /** Child object types; default COPY_TYPES. Ignored when `objects` is given. */
  types?: string[];
  /** Copy only these objects (plus their parents). */
  objects?: Array<{ type: string; uidWellbore: string; uid: string }>;
  /** Rename / re-uid on the target. The wellbore rename needs exactly one wellbore. */
  well?: { uid?: string; name?: string };
  wellbore?: { uid?: string; name?: string };
  /** What to do when the object already exists on the target. Default 'skip'. 'update' merges changes; logs get the missing tail. */
  existing?: 'skip' | 'update';
  /** Copy log data, not only headers. Default true. */
  logData?: boolean;
  /** Only report what would happen. */
  dryRun?: boolean;
}

export type CopyAction = 'create' | 'update' | 'skip' | 'unchanged';

export interface CopyItem {
  type: string;
  uid: string;
  uidWellbore?: string;
  name?: string;
  targetUid: string;
  action: CopyAction;
  status: 'planned' | 'done' | 'error';
  /** Data rows (logs), stations or intervals written. */
  rows?: number;
  message?: string;
  /** What the target's schema version could not hold (cross-version copies only). */
  warnings?: string[];
}

export interface CopyReport {
  dryRun: boolean;
  /** Schema versions spoken by the source and target; documents are converted when they differ. */
  versions?: { source: WitsmlVersion; target: WitsmlVersion };
  items: CopyItem[];
  errors: number;
  elapsedMs: number;
}

export interface CopyDeps {
  clientFor(ref: StoreRef): WitsmlClient;
  onItem?: (item: CopyItem) => void;
  onEvent?: (e: SyncEvent) => void;
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Bulk copy of a well (all or selected wellbores and objects) from one store to another.
 * Parents first, then each object; logs go through the sync engine so data is batched to the
 * server's limits, verified, and — when the log already exists — only the missing tail is sent.
 * One failing object does not stop the rest; every outcome is reported.
 */
export async function copyObjects(req: CopyRequest, deps: CopyDeps): Promise<CopyReport> {
  const started = Date.now();
  const dryRun = Boolean(req.dryRun);
  const existing = req.existing ?? 'skip';
  const src = deps.clientFor(req.source);
  const tgt = deps.clientFor(req.target);
  if (!src.version) await src.connect(req.source.version);
  if (!tgt.version) await tgt.connect(req.target.version);
  const srcVersion = src.version as WitsmlVersion;
  const tgtVersion = tgt.version as WitsmlVersion;
  const versions = { source: srcVersion, target: tgtVersion };
  /** Source document → target schema version; anything the target cannot hold is listed. */
  const toTarget = (xml: string, type: string): { xml: string; warnings?: string[] } => {
    const c = convertDocument(xml, type, tgtVersion);
    const warnings = c.issues.filter((i) => i.level === 'warning').map((i) => `${i.path}: ${i.message}`);
    return { xml: c.xml, warnings: warnings.length ? warnings : undefined };
  };

  const items: CopyItem[] = [];
  const record = (item: CopyItem) => {
    items.push(item);
    deps.onItem?.(item);
    return item;
  };

  const [well] = await src.getWells({ uidWell: req.uidWell });
  if (!well) throw new Error(`Source well ${req.uidWell} not found`);
  const tWellUid = req.well?.uid ?? well.uid;
  const tWellName = req.well?.name ?? well.name ?? tWellUid;

  let wellbores = await src.getWellbores({ uidWell: req.uidWell });
  const wanted = req.uidWellbores ?? (req.objects ? [...new Set(req.objects.map((o) => o.uidWellbore))] : undefined);
  if (wanted) wellbores = wellbores.filter((wb) => wanted.includes(wb.uid));
  if (req.wellbore && wellbores.length !== 1) throw new Error('A wellbore rename needs exactly one wellbore selected');

  /** Copies one non-log object document; returns the item. */
  const copyDoc = async (type: string, ids: { uidWell?: string; uidWellbore?: string; uid: string }, target: { uidWell: string; uidWellbore?: string; uid: string; nameWell?: string; nameWellbore?: string; name?: string }, label: { name?: string; uidWellbore?: string }): Promise<CopyItem> => {
    const tIds = type === 'well' ? { uidWell: target.uid } : type === 'wellbore' ? { uidWell: target.uidWell, uidWellbore: target.uid } : target;
    const exists = (await tgt.listObjects(type, tIds)).length > 0;
    const item: CopyItem = { type, uid: ids.uid, uidWellbore: label.uidWellbore, name: label.name, targetUid: target.uid, action: exists ? (existing === 'update' ? 'update' : 'skip') : 'create', status: 'planned' };
    if (dryRun || item.action === 'skip') return record({ ...item, status: item.action === 'skip' ? 'done' : 'planned' });
    try {
      const sIds = type === 'well' ? { uidWell: ids.uid } : type === 'wellbore' ? { uidWell: ids.uidWell, uidWellbore: ids.uid } : ids;
      const full = await src.getFromStore(type, idOnlyQuery(srcVersion, type, sIds), { returnElements: 'all' });
      const rewritten = rewriteObjectDocument(full.xmlOut, type, {
        uidWell: target.uidWell,
        uidWellbore: target.uidWellbore,
        uid: target.uid,
        nameWell: target.nameWell,
        nameWellbore: target.nameWellbore,
        name: target.name,
      });
      const { xml: doc, warnings } = toTarget(rewritten, type);
      item.warnings = warnings;
      if (item.action === 'create') {
        await tgt.addToStore(type, doc);
      } else {
        const current = await tgt.getFromStore(type, idOnlyQuery(tgtVersion, type, tIds), { returnElements: 'all' });
        // Merge only: elements the target has and the source lacks are left alone.
        const plan = planUpdate(rewriteObjectDocument(current.xmlOut, type, {}), doc, type);
        if (!plan.updateXml) return record({ ...item, action: 'unchanged', status: 'done' });
        await tgt.updateInStore(type, plan.updateXml);
        item.message = `${plan.changes.filter((c) => c.kind !== 'removed').length} field(s) updated`;
      }
      if ((await tgt.listObjects(type, tIds)).length === 0) throw new Error('write not confirmed: object missing on target');
      return record({ ...item, status: 'done' });
    } catch (e) {
      return record({ ...item, status: 'error', message: errorMessage(e) });
    }
  };

  const wellItem = await copyDoc('well', { uid: well.uid }, { uidWell: tWellUid, uid: tWellUid, name: tWellName }, { name: well.name });
  if (wellItem.status === 'error') return { dryRun, versions, items, errors: 1, elapsedMs: Date.now() - started };

  for (const wb of wellbores) {
    const tWbUid = req.wellbore?.uid ?? wb.uid;
    const tWbName = req.wellbore?.name ?? wb.name ?? tWbUid;
    const wbItem = await copyDoc('wellbore', { uidWell: well.uid, uid: wb.uid }, { uidWell: tWellUid, uid: tWbUid, nameWell: tWellName, name: tWbName }, { name: wb.name, uidWellbore: wb.uid });
    if (wbItem.status === 'error') continue;

    const refs: ObjectRef[] = [];
    if (req.objects) {
      for (const o of req.objects.filter((o) => o.uidWellbore === wb.uid)) refs.push({ type: o.type, uid: o.uid, uidWell: well.uid, uidWellbore: wb.uid });
    } else {
      for (const type of req.types ?? COPY_TYPES) {
        try {
          refs.push(...(await src.listObjects(type, { uidWell: well.uid, uidWellbore: wb.uid })).map((r) => ({ ...r, type })));
        } catch {
          // Type not supported by the source store: nothing to copy.
        }
      }
    }

    for (const ref of refs) {
      const target = { uidWell: tWellUid, uidWellbore: tWbUid, uid: ref.uid, nameWell: tWellName, nameWellbore: tWbName };
      if (ref.type !== 'log' || req.logData === false) {
        if (ref.type === 'log') {
          await copyLogHeader(ref, target);
          continue;
        }
        await copyDoc(ref.type, { uidWell: well.uid, uidWellbore: wb.uid, uid: ref.uid }, target, { name: ref.name, uidWellbore: wb.uid });
        continue;
      }
      await copyLog(ref, wb.uid, target);
    }
  }

  async function copyLogHeader(ref: ObjectRef, target: { uidWell: string; uidWellbore: string; uid: string; nameWell: string; nameWellbore: string }): Promise<void> {
    const exists = (await tgt.listObjects('log', target)).length > 0;
    const item: CopyItem = { type: 'log', uid: ref.uid, uidWellbore: ref.uidWellbore, name: ref.name, targetUid: ref.uid, action: exists ? 'skip' : 'create', status: exists ? 'done' : 'planned', message: 'header only' };
    if (dryRun || exists) {
      record(item);
      return;
    }
    try {
      const full = await src.getFromStore('log', idOnlyQuery(srcVersion, 'log', { uidWell: ref.uidWell, uidWellbore: ref.uidWellbore, uid: ref.uid }), { returnElements: 'header-only' });
      const { xml, warnings } = toTarget(rewriteObjectDocument(full.xmlOut, 'log', target), 'log');
      await tgt.addToStore('log', xml);
      record({ ...item, status: 'done', warnings });
    } catch (e) {
      record({ ...item, status: 'error', message: errorMessage(e) });
    }
  }

  async function copyLog(ref: ObjectRef, uidWellbore: string, target: { uidWell: string; uidWellbore: string; uid: string }): Promise<void> {
    const exists = (await tgt.listObjects('log', target)).length > 0;
    const base: CopyItem = { type: 'log', uid: ref.uid, uidWellbore, name: ref.name, targetUid: ref.uid, action: exists ? (existing === 'update' ? 'update' : 'skip') : 'create', status: 'planned' };
    if (dryRun || base.action === 'skip') {
      record({ ...base, status: base.action === 'skip' ? 'done' : 'planned' });
      return;
    }
    try {
      const [header] = await src.getLogHeaders({ uidWell: req.uidWell, uidWellbore, uid: ref.uid });
      const kind = header?.indexType === 'date time' ? 'timeLog' : 'depthLog';
      const runner = new SyncJobRunner(
        {
          id: `copy-${ref.uid}`,
          name: `copy ${ref.uid}`,
          source: { ...req.source, uidWell: req.uidWell, uidWellbore },
          targets: [
            {
              id: 'target',
              name: 'target',
              store: req.target,
              well: { uid: target.uidWell, name: req.well?.name },
              wellbore: { uid: target.uidWellbore, name: req.wellbore?.name },
              [kind]: { sourceUid: ref.uid },
            },
          ],
          gapScan: { enabled: false },
        },
        { clientFor: deps.clientFor, checkpoints: new MemoryCheckpointStore(), onEvent: deps.onEvent },
      );
      await runner.runOnce();
      const st = runner.status.targets[0][kind];
      record({ ...base, status: 'done', rows: st?.rowsWrittenLastRun ?? 0, message: `${st?.rowsWrittenLastRun ?? 0} rows written` });
    } catch (e) {
      record({ ...base, status: 'error', message: errorMessage(e) });
    }
  }

  return { dryRun, versions, items, errors: items.filter((i) => i.status === 'error').length, elapsedMs: Date.now() - started };
}
