import type { WitsmlClient } from '@openwitsml/core';

/**
 * A minimal in-memory WITSML-ish store standing in for WitsmlClient: wells/wellbores by uid, one log
 * with rows keyed by ISO time. Enough to prove the replication loop's contract without SOAP.
 */
export function fakeStore(name: string) {
  const wells = new Map<string, string>();
  const wellbores = new Map<string, string>();
  const logs = new Map<string, { curves: string[]; units: string[]; rows: string[][] }>();
  const objects = new Map<string, string>(); // `${type}:${uid}` → xml
  const calls: string[] = [];
  const updates: string[] = [];
  const client = {
    version: '1.4.1.1',
    url: name,
    async connect() {
      return {} as never;
    },
    async getWells(o?: { uidWell?: string }) {
      if (o?.uidWell && o.uidWell !== 'W' && !wells.has(o.uidWell)) return [];
      return [{ uid: o?.uidWell ?? 'W', name: 'Rig Well', raw: undefined }];
    },
    async getWellbores(o?: { uidWellbore?: string }) {
      if (o?.uidWellbore && o.uidWellbore !== 'B' && !wellbores.has(o.uidWellbore)) return [];
      return [{ uid: o?.uidWellbore ?? 'B', uidWell: 'W', name: 'Rig WB', raw: undefined }];
    },
    async listObjects(type: string, ids: { uidWell?: string; uidWellbore?: string; uid?: string }) {
      calls.push(`list ${type}`);
      if (type === 'well') return wells.has(ids.uidWell ?? '') ? [{ type, uid: ids.uidWell ?? '' }] : [];
      if (type === 'wellbore') return wellbores.has(ids.uidWellbore ?? '') ? [{ type, uid: ids.uidWellbore ?? '' }] : [];
      if (type === 'log') return [...logs.keys()].filter((uid) => !ids.uid || uid === ids.uid).map((uid) => ({ type, uid, name: `${name} ${uid}` }));
      if (!ids.uid) return [...objects.keys()].filter((k) => k.startsWith(`${type}:`)).map((k) => ({ type, uid: k.slice(type.length + 1) }));
      return objects.has(`${type}:${ids.uid ?? ''}`) ? [{ type, uid: ids.uid ?? '' }] : [];
    },
    async getFromStore(type: string, query: string) {
      calls.push(`getFromStore ${type}`);
      const stored = type === 'well' ? wells.get(/uid="([^"]*)"/.exec(query)?.[1] ?? '') : type === 'wellbore' ? wellbores.get(/ uid="([^"]*)"/.exec(query)?.[1] ?? '') : undefined;
      if (stored) return { result: 1, partial: false, elapsedMs: 1, xmlOut: stored };
      if (type === 'well') return { result: 1, partial: false, elapsedMs: 1, xmlOut: `<wells version="1.4.1.1"><well uid="W"><name>Rig Well</name><timeZone>Z</timeZone></well></wells>` };
      if (type === 'wellbore') return { result: 1, partial: false, elapsedMs: 1, xmlOut: `<wellbores version="1.4.1.1"><wellbore uidWell="W" uid="B"><nameWell>Rig Well</nameWell><name>Rig WB</name></wellbore></wellbores>` };
      const uid = / uid="([^"]+)"/.exec(query)?.[1] ?? '';
      return { result: 1, partial: false, elapsedMs: 1, xmlOut: objects.get(`${type}:${uid}`) ?? `<${type}s version="1.4.1.1"/>` };
    },
    async addToStore(type: string, xml: string) {
      calls.push(`add ${type}`);
      if (type === 'well') wells.set(/uid="([^"]+)"/.exec(xml)?.[1] ?? '', xml);
      if (type === 'wellbore') wellbores.set(/ uid="([^"]+)"/.exec(xml)?.[1] ?? '', xml);
      if (!['well', 'wellbore', 'log'].includes(type)) objects.set(`${type}:${/ uid="([^"]+)"/.exec(xml)?.[1] ?? ''}`, xml);
      if (type === 'log') {
        const uid = / uid="([^"]+)"/.exec(xml)?.[1] ?? '';
        const curves = [...xml.matchAll(/<mnemonic>([^<]+)<\/mnemonic>/g)].map((m) => m[1]);
        const units = [...xml.matchAll(/<unit>([^<]+)<\/unit>/g)].map((m) => m[1]);
        logs.set(uid, { curves, units, rows: [] });
      }
      return { result: 1, elapsedMs: 1 };
    },
    async updateInStore(type: string, xml: string) {
      // Adding curves to an existing log: logCurveInfo elements without data.
      if (type === 'log' && !xml.includes('<logData>')) {
        const uid = / uid="([^"]+)"/.exec(xml)?.[1] ?? '';
        const log = logs.get(uid);
        if (log) {
          calls.push('update log header');
          for (const m of xml.matchAll(/<logCurveInfo[^>]*>\s*<mnemonic>([^<]+)<\/mnemonic>\s*(?:<classWitsml>[^<]*<\/classWitsml>\s*)?<unit>([^<]*)<\/unit>/g)) {
            if (!log.curves.includes(m[1])) {
              log.curves.push(m[1]);
              log.units.push(m[2]);
              for (const r of log.rows) r.push('');
            }
          }
          return { result: 1, elapsedMs: 1 };
        }
      }
      if (type !== 'log') {
        calls.push(`update ${type}`);
        updates.push(xml);
        if (type === 'well' || type === 'wellbore') return { result: 1, elapsedMs: 1 };
        const key = `${type}:${/ uid="([^"]+)"/.exec(xml)?.[1] ?? ''}`;
        const prev = objects.get(key);
        if (type === 'trajectory' && prev) {
          // Like a real store: an update upserts the stations it names and leaves the others alone.
          const incoming = new Set([...xml.matchAll(/<trajectoryStation uid="([^"]+)">/g)].map((m) => m[1]));
          const kept = [...prev.matchAll(/<trajectoryStation uid="([^"]+)">.*?<\/trajectoryStation>/gs)].filter((m) => !incoming.has(m[1])).map((m) => m[0]).join('');
          objects.set(key, xml.replace('</trajectory>', `${kept}</trajectory>`));
        } else objects.set(key, xml);
        return { result: 1, elapsedMs: 1 };
      }
      calls.push('update log');
      const uid = / uid="([^"]+)"/.exec(xml)?.[1] ?? '';
      const log = logs.get(uid);
      if (!log) return { result: -433, elapsedMs: 1 };
      // Rows land in the log's column order whatever order the document names the curves; a row
      // at an index the log already has is replaced, like a store's upsert.
      const names = /<mnemonicList>([^<]*)<\/mnemonicList>/.exec(xml)?.[1].split(',') ?? log.curves;
      const cols = names.map((m) => log.curves.indexOf(m));
      for (const m of xml.matchAll(/<data>([^<]*)<\/data>/g)) {
        const cells = m[1].split(',');
        const row = new Array<string>(log.curves.length).fill('');
        cells.forEach((c, i) => {
          if (cols[i] >= 0) row[cols[i]] = c;
        });
        const at = log.rows.findIndex((r) => r[0] === row[0]);
        if (at >= 0) log.rows[at] = log.rows[at].map((v, i) => (row[i] !== '' ? row[i] : v));
        else log.rows.push(row);
      }
      return { result: 1, elapsedMs: 1 };
    },
    async deleteFromStore(type: string, xml: string) {
      calls.push(`delete ${type}`);
      const uid = / uid="([^"]+)"/.exec(xml)?.[1] ?? '';
      if (type === 'log') {
        const log = logs.get(uid);
        // A range delete removes the rows inside [start, end]; a curve delete removes the named curves.
        const from = /<startDateTimeIndex>([^<]+)<\/startDateTimeIndex>/.exec(xml)?.[1];
        const to = /<endDateTimeIndex>([^<]+)<\/endDateTimeIndex>/.exec(xml)?.[1];
        const curves = [...xml.matchAll(/<logCurveInfo[^>]*>\s*<mnemonic>([^<]+)<\/mnemonic>\s*<\/logCurveInfo>/g)].map((m) => m[1]);
        if (log && (from || to)) {
          log.rows = log.rows.filter((r) => (from && Date.parse(r[0]) < Date.parse(from)) || (to && Date.parse(r[0]) > Date.parse(to)));
          return { result: 1, elapsedMs: 1 };
        }
        if (log && curves.length) {
          const drop = new Set(log.curves.map((m, i) => (curves.includes(m) ? i : -1)).filter((i) => i >= 0));
          log.curves = log.curves.filter((_, i) => !drop.has(i));
          log.units = log.units.filter((_, i) => !drop.has(i));
          log.rows = log.rows.map((r) => r.filter((_, i) => !drop.has(i)));
          return { result: 1, elapsedMs: 1 };
        }
      }
      // A partial delete names the stations to drop; a bare object query deletes the object.
      const stations = [...xml.matchAll(/<trajectoryStation uid="([^"]+)"\/>/g)].map((m) => m[1]);
      if (stations.length) {
        const key = `${type}:${uid}`;
        let doc = objects.get(key) ?? '';
        for (const s of stations) doc = doc.replace(new RegExp(`<trajectoryStation uid="${s}">.*?</trajectoryStation>`, 's'), '');
        objects.set(key, doc);
        return { result: 1, elapsedMs: 1 };
      }
      if (type === 'log') logs.delete(uid);
      else objects.delete(`${type}:${uid}`);
      return { result: 1, elapsedMs: 1 };
    },
    async getLogHeaders(ids: { uid?: string }) {
      const log = logs.get(ids.uid ?? '');
      return log ? [header(ids.uid ?? '', log)] : [];
    },
    async getLogLimits(ids: { uid?: string }) {
      calls.push('limits');
      const log = logs.get(ids.uid ?? '');
      return log ? [header(ids.uid ?? '', log)] : [];
    },
    async getLogData(req: { uid?: string; startDateTimeIndex?: string; endDateTimeIndex?: string; mnemonics?: string[]; maxReturnNodes?: number }) {
      calls.push(`data from ${req.startDateTimeIndex ?? 'start'}`);
      const log = logs.get(req.uid ?? '');
      if (!log) return { log: undefined, partial: false, elapsedMs: 1 };
      let rows = [...log.rows]
        .sort((a, b) => Date.parse(a[0]) - Date.parse(b[0]))
        .filter((r) => !req.startDateTimeIndex || Date.parse(r[0]) >= Date.parse(req.startDateTimeIndex))
        .filter((r) => !req.endDateTimeIndex || Date.parse(r[0]) <= Date.parse(req.endDateTimeIndex));
      const max = req.maxReturnNodes ?? Infinity;
      const partial = rows.length > max;
      rows = rows.slice(0, max);
      // A curve subset always includes the index curve, like a real store.
      const cols = req.mnemonics ? log.curves.map((m, i) => (i === 0 || req.mnemonics?.includes(m) ? i : -1)).filter((i) => i >= 0) : log.curves.map((_, i) => i);
      return {
        log: { ...header(req.uid ?? '', log), data: [{ mnemonics: cols.map((i) => log.curves[i]), units: cols.map((i) => log.units[i]), rows: rows.map((r) => cols.map((i) => r[i])) }] },
        partial,
        elapsedMs: 1,
      };
    },
  };
  function header(uid: string, log: { curves: string[]; units: string[]; rows: string[][] }) {
    const sorted = [...log.rows].sort((a, b) => Date.parse(a[0]) - Date.parse(b[0]));
    return {
      uid,
      uidWell: 'W',
      uidWellbore: 'B',
      name: `${name} log`,
      indexType: 'date time',
      indexCurve: log.curves[0],
      startDateTimeIndex: sorted[0]?.[0],
      endDateTimeIndex: sorted[sorted.length - 1]?.[0],
      dataRowCount: log.rows.length,
      curves: log.curves.map((m, i) => {
        const withValue = sorted.filter((r) => r[i] !== '' && r[i] !== undefined);
        return { mnemonic: m, unit: log.units[i], typeLogData: i === 0 ? 'date time' : 'double', minDateTimeIndex: withValue[0]?.[0], maxDateTimeIndex: withValue[withValue.length - 1]?.[0] };
      }),
      data: [],
      raw: undefined,
    };
  }
  return { client: client as unknown as WitsmlClient, wells, wellbores, logs, objects, calls, updates };
}

