import { isInlineStore, type SyncJobConfig } from '@openwitsml/sync-engine';

/**
 * Naming templates in a job's target uids and names, so one job definition copied from rig to rig
 * cannot collide in town:
 *
 *   {uid}   the source uid of the same object (well, wellbore or log)
 *   {rig}   the source connection's name, as a slug (`Rig 12 EDR` → `rig-12-edr`)
 *   {job}   the job's name, as a slug
 *
 * `{uid}-{rig}` as the target well uid gives `Noor-01-rig-12-edr`. The stored job keeps the template;
 * the runner gets the resolved copy.
 */
export function slug(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function hasTemplate(s: string | undefined): boolean {
  return /\{(uid|rig|job)\}/.test(s ?? '');
}

export function resolveTemplates(cfg: SyncJobConfig, rigName: string | undefined): SyncJobConfig {
  const rig = slug(rigName ?? (isInlineStore(cfg.source) ? cfg.source.url.replace(/^https?:\/\//, '') : cfg.source.connectionId));
  const job = slug(cfg.name);
  const fill = (s: string | undefined, uid: string): string | undefined => (s === undefined ? undefined : s.replaceAll('{uid}', uid).replaceAll('{rig}', rig).replaceAll('{job}', job));
  const log = <T extends { sourceUid: string; targetUid?: string; targetName?: string } | undefined>(spec: T): T =>
    spec ? ({ ...spec, targetUid: fill(spec.targetUid, spec.sourceUid), targetName: fill(spec.targetName, spec.sourceUid) } as T) : spec;
  return {
    ...cfg,
    targets: cfg.targets.map((t) => ({
      ...t,
      well: t.well ? { uid: fill(t.well.uid, cfg.source.uidWell), name: fill(t.well.name, cfg.source.uidWell) } : t.well,
      wellbore: t.wellbore ? { uid: fill(t.wellbore.uid, cfg.source.uidWellbore), name: fill(t.wellbore.name, cfg.source.uidWellbore) } : t.wellbore,
      timeLog: log(t.timeLog),
      depthLog: log(t.depthLog),
      trajectory: log(t.trajectory),
      mudLog: log(t.mudLog),
    })),
  };
}

/** The target store and the well/wellbore uids a job will write there: what two jobs must not share. */
export function targetKeys(cfg: SyncJobConfig, rigName: string | undefined): Array<{ store: string; uidWell: string; uidWellbore: string; targetId: string }> {
  const resolved = resolveTemplates(cfg, rigName);
  return resolved.targets.map((t) => ({
    targetId: t.id,
    store: !t.store ? `folder:${(t.folder?.path ?? '').toLowerCase()}` : isInlineStore(t.store) ? t.store.url : t.store.connectionId,
    uidWell: t.well?.uid ?? resolved.source.uidWell,
    uidWellbore: t.wellbore?.uid ?? resolved.source.uidWellbore,
  }));
}
