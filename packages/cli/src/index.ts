#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  HttpError,
  SoapFaultError,
  TransportError,
  WitsmlClient,
  WitsmlError,
  isWitsmlVersion,
  newObjectTemplate,
  parseElementTree,
  planUpdate,
  validateWriteDocument,
  type IndexType,
  type ValidationIssue,
  type WitsmlVersion,
} from '@openwitsml/core';
import { closeNodeTransport, nodeTransport } from '@openwitsml/core/node';
import { toCsv, toLas } from '@openwitsml/export';
import { analyseLog, compareLogs, COPY_TYPES, copyObjects, importLas, isInlineStore, JsonCheckpointStore, offsetLog, pruneEmptyCurves, spliceLogs, SyncJobRunner, trimLog, type StoreRef, type SyncJobConfig } from '@openwitsml/sync-engine';
import { defaultDataDir, StateDb, type AuditEntry } from '@openwitsml/state';

const HELP = `openwitsml — WITSML 1.3.1.1 / 1.4.1.1 store client

Usage: openwitsml <command> [options]

Connection (flags or env WITSML_URL / WITSML_USER / WITSML_PASS):
  --url <u>  --user <u>  --pass <p>  [--insecure] [--version 1.4.1.1] [--trace]

Commands:
  connect                                 GetVersion + GetCap summary
  cap                                     full capabilities (JSON)
  wells [--active]                        list wells
  wellbores --well <uid>                  list wellbores of a well
  logs --well <uid> --wellbore <uid>      log limits (index ranges, row counts)
  log --well --wellbore --uid <uid>       full log header incl. curves
  data --well --wellbore --uid <uid> [--start <v> --end <v>] [--mnemonics A,B] [--latest N] [--csv | --las]
  objects --type <t> --well <uid> [--wellbore <uid>]   id-only listing of any object type
  query --type <t> --file <q.xml> [--options "returnElements=all"]   raw GetFromStore
  add | update | delete --type <t> --file <x.xml> [--options ...] [--dry-run] [--force]
                                          AddToStore / UpdateInStore / DeleteFromStore, checked first against
                                          GetCap (--dry-run: check only; --force: send despite errors)
  template --type <t> --uid <uid> --name <n> [--well <uid> --wellbore <uid>] [--index time]
                                          print a minimal AddToStore document for a new object
  diff --type <t> --file <edited.xml> [--apply]
                                          compare an edited object with the store; print (or --apply) the minimal
                                          UpdateInStore plus a partial DeleteFromStore for removed elements
  copy --well <uid> --to-url <u> [--to-user --to-pass --to-version 1.3.1.1] [--wellbore a,b] [--types log,trajectory]
       [--target-well <uid>] [--target-well-name <n>] [--update] [--headers-only] [--dry-run]
                                          bulk copy a well's wellbores and objects to another store
  analyse --well --wellbore --uid <uid> [--from <v> --to <v>] [--mnemonics A,B]
                                          coverage of a log: nulls per curve and where, steps and gaps, empty curves, header checks
  compare --well --wellbore --uid <uid> --to-url <u> [--to-user --to-pass] [--to-well --to-wellbore --to-uid]
          [--from --to] [--mnemonics A,B] [--map ROP=ROPA,SPP=SPPA] [--tolerance 1e-9]
                                          a log against another (rig vs town): curve sets, units, rows on one side only, differing values
  trim --well --wellbore --uid <uid> [--keep-from <v>] [--keep-to <v>] [--dry-run]
                                          delete the rows outside the window
  offset --well --wellbore --uid <uid> --delta <n> [--from --to] [--dry-run]
                                          move the index of the rows in the window by n (seconds for time logs, units for depth logs)
  splice --well --wellbore --sources <uid1,uid2,…> --uid <target uid> [--name <n>] [--from --to] [--dry-run]
                                          merge logs of one wellbore into one; the first source wins where both have a value
  prune-curves --well --wellbore --uid <uid> [--dry-run]
                                          delete the curves that hold no value at all
  import-las --file <x.las> --well <uid> --wellbore <uid> [--uid <log uid>] [--name <n>] [--index time|depth]
             [--mnemonics A,B] [--existing append] [--dry-run]
                                          a LAS 2.0/3.0 file becomes a log (created, or extended with --existing append)
  explain <code>                          server text for a return code
  sync --config <job.json> [--once]       run a rig->town replication job (inline store urls; a target may be a folder
                                          of CSV/LAS files: "folder": {"path": ...}); --once catches up and exits
`;

const { values: v, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: 'string', short: 'u' },
    user: { type: 'string' },
    pass: { type: 'string' },
    insecure: { type: 'boolean' },
    version: { type: 'string' },
    trace: { type: 'boolean' },
    well: { type: 'string' },
    wellbore: { type: 'string' },
    uid: { type: 'string' },
    type: { type: 'string' },
    file: { type: 'string' },
    options: { type: 'string' },
    start: { type: 'string' },
    end: { type: 'string' },
    mnemonics: { type: 'string' },
    latest: { type: 'string' },
    active: { type: 'boolean' },
    csv: { type: 'boolean' },
    las: { type: 'boolean' },
    config: { type: 'string' },
    once: { type: 'boolean' },
    name: { type: 'string' },
    index: { type: 'string' },
    'dry-run': { type: 'boolean' },
    force: { type: 'boolean' },
    apply: { type: 'boolean' },
    'to-url': { type: 'string' },
    'to-user': { type: 'string' },
    'to-pass': { type: 'string' },
    'to-version': { type: 'string' },
    'no-audit': { type: 'boolean' },
    types: { type: 'string' },
    'target-well': { type: 'string' },
    'target-well-name': { type: 'string' },
    update: { type: 'boolean' },
    'headers-only': { type: 'boolean' },
    from: { type: 'string' },
    to: { type: 'string' },
    'keep-from': { type: 'string' },
    'keep-to': { type: 'string' },
    delta: { type: 'string' },
    sources: { type: 'string' },
    'to-well': { type: 'string' },
    'to-wellbore': { type: 'string' },
    'to-uid': { type: 'string' },
    map: { type: 'string' },
    tolerance: { type: 'string' },
    existing: { type: 'string' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

const command = positionals[0];
if (!command || v.help) {
  process.stdout.write(HELP);
  // Help that was asked for is success; a missing command is a usage error.
  process.exit(v.help ? 0 : 1);
}

function need<T>(value: T | undefined, flag: string): T {
  if (value === undefined) {
    process.stderr.write(`Missing ${flag}\n`);
    process.exit(2);
  }
  return value;
}

// `sync` takes its endpoints from the job file; every other command talks to one store.
const url = command === 'sync' || command === 'template' ? (v.url ?? process.env.WITSML_URL ?? 'http://unused.invalid/') : need(v.url ?? process.env.WITSML_URL, '--url (or WITSML_URL)');
const preferred = v.version;
if (preferred !== undefined && !isWitsmlVersion(preferred)) {
  process.stderr.write(`--version must be 1.3.1.1 or 1.4.1.1\n`);
  process.exit(2);
}

const client = new WitsmlClient({
  url,
  username: v.user ?? process.env.WITSML_USER,
  password: v.pass ?? process.env.WITSML_PASS,
  insecureTls: v.insecure,
  version: preferred,
  transport: nodeTransport,
  onCall: v.trace
    ? (c) => process.stderr.write(`[${c.operation}] ${c.elapsedMs} ms → ${c.response ? `Result ${c.response.result}` : 'error'}\n`)
    : undefined,
});

function printIssues(issues: ValidationIssue[]): void {
  for (const i of issues) process.stderr.write(`  ${i.level.padEnd(7)} ${i.message}${i.code ? ` (${i.code})` : ''}\n`);
}

let stateDb: StateDb | undefined;
let auditBroken = false;

/**
 * Store writes made from the CLI go to the same audit trail as the daemon's (the data directory's
 * openwitsml.db), unless --no-audit. A data directory that cannot be opened is reported once and the
 * command carries on.
 */
function audit(entry: Omit<AuditEntry, 'at' | 'actor' | 'origin' | 'ok'> & { ok?: boolean }): void {
  if (v['no-audit'] || auditBroken) return;
  try {
    stateDb ??= StateDb.open(defaultDataDir());
    stateDb.audit({ origin: 'cli', ok: entry.result !== undefined && entry.result > 0, ...entry });
  } catch (e) {
    auditBroken = true;
    process.stderr.write(`warning: audit trail not written (${(e as Error).message}); pass --no-audit to silence\n`);
  }
}

function identityOf(type: string, xml: string): { uidWell?: string; uidWellbore?: string; uid?: string } {
  try {
    const a = parseElementTree(xml).children.find((c) => c.tag === type)?.attrs ?? {};
    return type === 'well' ? { uidWell: a.uid } : type === 'wellbore' ? { uidWell: a.uidWell, uidWellbore: a.uid } : { uidWell: a.uidWell, uidWellbore: a.uidWellbore, uid: a.uid };
  } catch {
    return {};
  }
}

const print = (data: unknown) => process.stdout.write(`${JSON.stringify(data, (k, val) => (k === 'raw' ? undefined : val), 2)}\n`);

async function run(): Promise<void> {
  switch (command) {
    case 'connect': {
      const info = await client.connect();
      print({
        url: info.url,
        versions: info.versions,
        using: info.version,
        server: { name: info.capabilities.name, vendor: info.capabilities.vendor, version: info.capabilities.version },
        functions: info.capabilities.functions.map((f) => `${f.name}(${f.dataObjects.map((d) => d.name).join(',')})`),
      });
      return;
    }
    case 'cap': {
      const info = await client.connect();
      print(info.capabilities);
      return;
    }
    case 'wells':
      print(await client.getWells({ activeOnly: v.active }));
      return;
    case 'wellbores':
      print(await client.getWellbores({ uidWell: need(v.well, '--well') }));
      return;
    case 'logs':
      print(await client.getLogLimits({ uidWell: need(v.well, '--well'), uidWellbore: need(v.wellbore, '--wellbore') }));
      return;
    case 'log':
      print(await client.getLogHeaders({ uidWell: need(v.well, '--well'), uidWellbore: need(v.wellbore, '--wellbore'), uid: need(v.uid, '--uid') }));
      return;
    case 'data': {
      const ids = { uidWell: need(v.well, '--well'), uidWellbore: need(v.wellbore, '--wellbore'), uid: need(v.uid, '--uid') };
      const [limits] = await client.getLogLimits({ ...ids, includeCurveInfo: false });
      if (!limits) throw new Error('Log not found');
      const indexType = (limits.indexType ?? 'measured depth') as IndexType;
      const isTime = indexType === 'date time';
      const result = await client.getLogData({
        ...ids,
        indexType,
        ...(isTime ? { startDateTimeIndex: v.start, endDateTimeIndex: v.end } : { startIndex: v.start, endIndex: v.end }),
        mnemonics: v.mnemonics?.split(',').map((m) => m.trim()).filter(Boolean),
        requestLatestValues: v.latest ? Number(v.latest) : undefined,
      });
      if (!result.log) throw new Error('Store returned no log');
      if (result.partial) process.stderr.write('warning: Result 2 — data truncated by the server\n');
      if (v.las) {
        const [wellInfo] = await client.getWells({ uidWell: ids.uidWell }).catch(() => []);
        process.stdout.write(toLas(result.log, { well: { name: wellInfo?.name, field: wellInfo?.field, country: wellInfo?.country, operator: wellInfo?.operator } }));
      } else if (v.csv) process.stdout.write(toCsv(result.log));
      else print(result);
      return;
    }
    case 'objects':
      print(await client.listObjects(need(v.type, '--type'), { uidWell: v.well, uidWellbore: v.wellbore }));
      return;
    case 'query': {
      const xml = readFileSync(need(v.file, '--file'), 'utf8');
      await client.connect();
      const r = await client.getFromStore(need(v.type, '--type'), xml, v.options, { throwOnError: false });
      process.stderr.write(`Result ${r.result}${r.suppMsgOut ? ` — ${r.suppMsgOut}` : ''} (${r.elapsedMs} ms)\n`);
      process.stdout.write(`${r.xmlOut}\n`);
      return;
    }
    case 'add':
    case 'update':
    case 'delete': {
      const xml = readFileSync(need(v.file, '--file'), 'utf8');
      const type = need(v.type, '--type');
      const info = await client.connect();
      const check = validateWriteDocument(command, xml, { type, version: info.version, capabilities: info.capabilities });
      printIssues(check.issues);
      if (v['dry-run']) {
        process.stdout.write(check.ok ? 'Pre-flight OK (not sent)\n' : 'Pre-flight FAILED (not sent)\n');
        if (!check.ok) process.exitCode = 1;
        return;
      }
      if (!check.ok && !v.force) {
        process.stderr.write('Not sent: fix the errors above or pass --force.\n');
        process.exitCode = 1;
        return;
      }
      const r =
        command === 'add'
          ? await client.addToStore(type, xml, v.options, { throwOnError: false })
          : command === 'update'
            ? await client.updateInStore(type, xml, v.options, { throwOnError: false })
            : await client.deleteFromStore(type, xml, v.options, { throwOnError: false });
      audit({ action: command, store: url, storeUrl: url, objectType: type, ...identityOf(type, xml), result: r.result, message: r.suppMsgOut || undefined, document: xml });
      const text = r.result < 1 ? await client.explain(r.result) : '';
      process.stdout.write(`Result ${r.result}${r.suppMsgOut ? ` — ${r.suppMsgOut}` : text ? ` — ${text}` : ''} (${r.elapsedMs} ms)\n`);
      if (r.result < 1) process.exitCode = 1;
      return;
    }
    case 'template': {
      const version = (preferred ?? '1.4.1.1') as WitsmlVersion;
      process.stdout.write(
        newObjectTemplate(version, need(v.type, '--type'), {
          uidWell: v.well,
          uidWellbore: v.wellbore,
          uid: need(v.uid, '--uid'),
          name: need(v.name, '--name'),
          indexType: v.index === 'time' ? 'date time' : 'measured depth',
        }),
      );
      return;
    }
    case 'diff': {
      const type = need(v.type, '--type');
      const edited = readFileSync(need(v.file, '--file'), 'utf8');
      const obj = parseElementTree(edited).children.find((c) => c.tag === type);
      if (!obj) throw new Error(`No <${type}> element in ${v.file}`);
      const ids =
        type === 'well'
          ? { uidWell: obj.attrs.uid }
          : type === 'wellbore'
            ? { uidWell: obj.attrs.uidWell, uidWellbore: obj.attrs.uid }
            : { uidWell: obj.attrs.uidWell, uidWellbore: obj.attrs.uidWellbore, uid: obj.attrs.uid };
      const info = await client.connect();
      const current = await client.getObjectXml(type, ids);
      if (!current) throw new Error(`${type} ${obj.attrs.uid} not found on the store`);
      const plan = planUpdate(current, edited, type);
      if (!plan.changes.length) {
        process.stdout.write('No changes.\n');
        return;
      }
      for (const c of plan.changes) {
        const values = c.before !== undefined || c.after !== undefined ? `: ${c.before ?? '(none)'} -> ${c.after ?? '(none)'}` : '';
        process.stdout.write(`  ${c.kind.padEnd(8)} ${c.path}${values}\n`);
      }
      if (!v.apply) {
        if (plan.updateXml) process.stdout.write(`\n--- UpdateInStore ---\n${plan.updateXml}`);
        if (plan.deleteXml) process.stdout.write(`\n--- DeleteFromStore (partial) ---\n${plan.deleteXml}`);
        process.stdout.write('\n(dry run: pass --apply to send)\n');
        return;
      }
      for (const [op, doc] of [
        ['update', plan.updateXml],
        ['delete', plan.deleteXml],
      ] as const) {
        if (!doc) continue;
        const check = validateWriteDocument(op, doc, { type, version: info.version, capabilities: info.capabilities });
        if (!check.ok && !v.force) {
          printIssues(check.issues);
          throw new Error(`${op} document failed pre-flight; nothing further sent`);
        }
        const r = op === 'update' ? await client.updateInStore(type, doc, v.options, { throwOnError: false }) : await client.deleteFromStore(type, doc, v.options, { throwOnError: false });
        audit({ action: op, store: url, storeUrl: url, objectType: type, ...ids, result: r.result, message: `diff --apply: ${plan.changes.length} change(s)${r.suppMsgOut ? `; ${r.suppMsgOut}` : ''}`, document: doc });
        process.stdout.write(`${op}: Result ${r.result}${r.suppMsgOut ? ` — ${r.suppMsgOut}` : ''} (${r.elapsedMs} ms)\n`);
        if (r.result < 1) {
          process.exitCode = 1;
          return;
        }
      }
      return;
    }
    case 'copy': {
      const source: StoreRef = { url, username: v.user ?? process.env.WITSML_USER, password: v.pass ?? process.env.WITSML_PASS, insecureTls: v.insecure, version: preferred as WitsmlVersion | undefined };
      const toVersion = v['to-version'] as WitsmlVersion | undefined;
      if (toVersion && !isWitsmlVersion(toVersion)) throw new Error(`--to-version must be 1.3.1.1 or 1.4.1.1, not ${toVersion}`);
      const target: StoreRef = { url: need(v['to-url'], '--to-url'), username: v['to-user'], password: v['to-pass'], insecureTls: v.insecure, version: toVersion };
      // Keyed by url and version: the same store can be both ends of a 1.3.1.1 <-> 1.4.1.1 copy.
      const key = (ref: { url: string; version?: string }) => `${ref.url}|${ref.version ?? ''}`;
      const clients = new Map<string, WitsmlClient>([[key({ url, version: preferred }), client]]);
      const clientFor = (ref: StoreRef): WitsmlClient => {
        if (!isInlineStore(ref)) throw new Error('copy uses inline urls');
        let c = clients.get(key(ref));
        if (!c) {
          c = new WitsmlClient({ url: ref.url, username: ref.username, password: ref.password, insecureTls: ref.insecureTls, version: ref.version, transport: nodeTransport });
          clients.set(key(ref), c);
        }
        return c;
      };
      const report = await copyObjects(
        {
          source,
          target,
          uidWell: need(v.well, '--well'),
          uidWellbores: v.wellbore?.split(',').map((s) => s.trim()),
          types: v.types ? v.types.split(',').map((s) => s.trim()) : COPY_TYPES,
          well: v['target-well'] || v['target-well-name'] ? { uid: v['target-well'], name: v['target-well-name'] } : undefined,
          existing: v.update ? 'update' : 'skip',
          logData: !v['headers-only'],
          dryRun: v['dry-run'],
        },
        {
          clientFor,
          onItem: (i) => {
            const where = i.uidWellbore && i.type !== 'wellbore' ? `${i.uidWellbore}/` : '';
            const renamed = i.targetUid !== i.uid ? ` -> ${i.targetUid}` : '';
            process.stdout.write(`  ${i.status.padEnd(7)} ${i.action.padEnd(9)} ${i.type.padEnd(11)} ${where}${i.uid}${renamed}${i.message ? `  (${i.message})` : ''}\n`);
            for (const w of i.warnings ?? []) process.stdout.write(`            ! ${w}\n`);
            if (!v['dry-run'] && i.status !== 'planned' && i.action !== 'skip' && i.action !== 'unchanged') {
              const tWell = v['target-well'] ?? v.well;
              const ids = i.type === 'well' ? { uidWell: i.targetUid } : i.type === 'wellbore' ? { uidWell: tWell, uidWellbore: i.targetUid } : { uidWell: tWell, uidWellbore: i.uidWellbore, uid: i.targetUid };
              audit({ action: i.action === 'create' ? 'add' : 'update', store: target.url, storeUrl: target.url, objectType: i.type, ...ids, ok: i.status === 'done', message: [`copied from ${url}`, i.message, ...(i.warnings ?? [])].filter(Boolean).join('; ') });
            }
          },
        },
      );
      if (report.versions && report.versions.source !== report.versions.target) process.stdout.write(`Converted ${report.versions.source} -> ${report.versions.target}\n`);
      process.stdout.write(`${report.dryRun ? 'Plan' : 'Copied'}: ${report.items.length} object(s), ${report.errors} error(s), ${report.elapsedMs} ms\n`);
      if (report.errors) process.exitCode = 1;
      return;
    }
    case 'analyse':
    case 'compare':
    case 'trim':
    case 'offset':
    case 'splice':
    case 'prune-curves': {
      const store: StoreRef = { url, username: v.user ?? process.env.WITSML_USER, password: v.pass ?? process.env.WITSML_PASS, insecureTls: v.insecure, version: preferred as WitsmlVersion | undefined };
      const others = new Map<string, WitsmlClient>();
      const clientFor = (ref: StoreRef): WitsmlClient => {
        if (!isInlineStore(ref)) throw new Error('QA/QC commands use inline urls');
        if (ref.url === url) return client;
        let c = others.get(ref.url);
        if (!c) {
          c = new WitsmlClient({ url: ref.url, username: ref.username, password: ref.password, insecureTls: ref.insecureTls, version: ref.version, transport: nodeTransport });
          others.set(ref.url, c);
        }
        return c;
      };
      const deps = { clientFor };
      const log = { uidWell: need(v.well, '--well'), uidWellbore: need(v.wellbore, '--wellbore'), uid: command === 'splice' ? need(v.uid, '--uid (the target log)') : need(v.uid, '--uid') };
      const window = v.from || v.to ? { from: v.from, to: v.to } : undefined;
      const out = (data: unknown, lines: string[]) => {
        if (v.json) print(data);
        else process.stdout.write(lines.join('\n') + '\n');
      };
      if (command === 'analyse') {
        const r = await analyseLog({ store, log, window, mnemonics: v.mnemonics?.split(',').map((m) => m.trim()) }, deps);
        const t = r.log.indexType === 'date time' ? ' s' : '';
        out(r, [
          `${r.log.name ?? r.log.uid}: ${r.rows} rows${r.truncated ? ' (capped)' : ''} ${r.window.from ?? r.log.start ?? ''}..${r.window.to ?? r.log.end ?? ''}; ${r.log.curves} curves` +
            (r.step ? `; typical step ${r.step.typical}${t}, largest gap ${r.step.largestGap.size}${t} at ${r.step.largestGap.from}` : '') +
            (r.duplicateIndexes ? `; ${r.duplicateIndexes} repeated index values` : ''),
          ...r.headerIssues.map((i) => `  header: ${i}`),
          ...(r.emptyCurves.length ? [`  no value anywhere: ${r.emptyCurves.join(', ')}`] : []),
          ...r.curves.map((c) => `  ${c.mnemonic.padEnd(12)} ${String(c.values).padStart(8)} values ${String(Math.round(c.nullShare * 100)).padStart(3)}% null${c.longestNullRun.rows ? `; longest null run ${c.longestNullRun.rows} rows from ${c.longestNullRun.from}` : ''}${c.constant ? '; constant' : ''}${c.noUnit ? '; no unit' : ''}`),
        ]);
        return;
      }
      if (command === 'compare') {
        const b: StoreRef = { url: need(v['to-url'], '--to-url'), username: v['to-user'], password: v['to-pass'], insecureTls: v.insecure, version: v['to-version'] as WitsmlVersion | undefined };
        const mapping = Object.fromEntries((v.map ?? '').split(',').filter(Boolean).map((pair) => pair.split('=').map((x) => x.trim()) as [string, string]));
        const r = await compareLogs({ a: { store, log }, b: { store: b, log: { uidWell: v['to-well'] ?? log.uidWell, uidWellbore: v['to-wellbore'] ?? log.uidWellbore, uid: v['to-uid'] ?? log.uid } }, window, mnemonics: v.mnemonics?.split(',').map((m) => m.trim()), mapping, tolerance: v.tolerance ? Number(v.tolerance) : undefined }, deps);
        out(r, [
          r.indexMismatch ? `index kinds differ (${r.indexMismatch}); rows not compared` : r.identical ? `identical: ${r.rowsInBoth} rows, same values on every compared curve` : `${r.rowsInBoth} rows on both; ${r.rowsOnlyInA.count} only in a (${r.a.uid})${r.rowsOnlyInA.sample.length ? ` e.g. ${r.rowsOnlyInA.sample.slice(0, 3).join(', ')}` : ''}; ${r.rowsOnlyInB.count} only in b (${r.b.uid})${r.rowsOnlyInB.sample.length ? ` e.g. ${r.rowsOnlyInB.sample.slice(0, 3).join(', ')}` : ''}${r.truncated ? ' (capped)' : ''}`,
          ...(r.curvesOnlyInA.length ? [`  curves only in a (${r.a.uid}): ${r.curvesOnlyInA.join(', ')}`] : []),
          ...(r.curvesOnlyInB.length ? [`  curves only in b (${r.b.uid}): ${r.curvesOnlyInB.join(', ')}`] : []),
          ...(r.unitDifferences.length ? [`  units differ: ${r.unitDifferences.map((u) => `${u.mnemonic} ${u.a ?? '?'} vs ${u.b ?? '?'}`).join(', ')}`] : []),
          ...r.curves.filter((c) => c.differing || c.nullOnlyInA || c.nullOnlyInB).map((c) => `  ${c.mnemonic.padEnd(12)}${c.bMnemonic !== c.mnemonic ? ` (${c.bMnemonic})` : ''}${c.converted ? ` [${c.unitB} -> ${c.unitA}]` : ''}: ${c.differing} differ, ${c.nullOnlyInA} null only in a, ${c.nullOnlyInB} null only in b${c.sample.length ? `; e.g. ${c.sample.slice(0, 3).map((x) => `${x.index} ${x.a} vs ${x.b}`).join('; ')}` : ''}`),
        ]);
        if (!r.identical) process.exitCode = 1;
        return;
      }
      if (command === 'trim') {
        const r = await trimLog({ store, log, keep: { from: v['keep-from'], to: v['keep-to'] }, dryRun: v['dry-run'] }, deps);
        if (!r.dryRun && r.rowsRemoved) audit({ action: 'qaqc.trim', store: url, storeUrl: url, objectType: 'log', ...log, ok: true, message: `trimmed to ${v['keep-from'] ?? 'start'}..${v['keep-to'] ?? 'end'}: ${r.rowsRemoved} row(s) removed` });
        out(r, [`${r.dryRun ? 'would remove' : 'removed'} ${r.rowsRemoved} row(s)${r.removeBefore ? `; ${r.removeBefore.rows} before ${r.removeBefore.to}` : ''}${r.removeAfter ? `; ${r.removeAfter.rows} after ${r.removeAfter.from}` : ''}${r.after ? `; now ${r.after.start}..${r.after.end}` : ''}${r.notes.length ? ` (${r.notes.join('; ')})` : ''}`]);
        return;
      }
      if (command === 'offset') {
        const delta = Number(need(v.delta, '--delta'));
        const r = await offsetLog({ store, log, delta, window, dryRun: v['dry-run'] }, deps);
        if (!r.dryRun && r.rows) audit({ action: 'qaqc.offset', store: url, storeUrl: url, objectType: 'log', ...log, ok: !r.restored, message: `${r.rows} row(s) moved by ${delta}${r.restored ? '; FAILED, originals written back' : ''}` });
        out(r, [`${r.dryRun ? 'would move' : r.restored ? 'failed and put back' : 'moved'} ${r.rows} row(s)${r.shifted ? ` to ${r.shifted.from}..${r.shifted.to}` : ''}${r.notes.length ? ` (${r.notes.join('; ')})` : ''}`]);
        if (r.restored) process.exitCode = 1;
        return;
      }
      if (command === 'splice') {
        const uids = need(v.sources, '--sources').split(',').map((x) => x.trim()).filter(Boolean);
        const r = await spliceLogs({ sources: uids.map((uid) => ({ store, log: { uidWell: log.uidWell, uidWellbore: log.uidWellbore, uid } })), target: { store, log: { ...log, name: v.name } }, window, dryRun: v['dry-run'] }, deps);
        if (!r.dryRun) audit({ action: r.created ? 'add' : 'update', store: url, storeUrl: url, objectType: 'log', ...log, ok: true, message: `spliced ${r.rows} row(s) from ${uids.join(', ')}${r.created ? '; log created' : ''}` });
        out(r, [`${r.dryRun ? 'would write' : 'wrote'} ${r.rows} row(s) into ${log.uid}${r.created ? ' (created)' : ''}; curves ${r.curves.join(', ')}${r.curvesAdded.length ? `; added ${r.curvesAdded.join(', ')}` : ''}`, ...r.perSource.map((p) => `  ${p.uid}: ${p.rows} rows, ${p.valuesUsed} values used`), ...r.notes.map((n) => `  ${n}`)]);
        return;
      }
      const r = await pruneEmptyCurves({ store, log, dryRun: v['dry-run'] }, deps);
      if (!r.dryRun && r.removed.length) audit({ action: 'qaqc.prune-curves', store: url, storeUrl: url, objectType: 'log', ...log, ok: true, message: `removed empty curve(s) ${r.removed.join(', ')}` });
      out(r, [r.removed.length ? `removed ${r.removed.join(', ')}` : r.empty.length ? `empty: ${r.empty.join(', ')}${r.dryRun ? ' (dry run)' : ''}` : 'every curve holds at least one value']);
      return;
    }
    case 'import-las': {
      const las = readFileSync(need(v.file, '--file'), 'utf8');
      const uidWell = need(v.well, '--well');
      const uidWellbore = need(v.wellbore, '--wellbore');
      if (v.existing !== undefined && v.existing !== 'append' && v.existing !== 'fail') throw new Error('--existing must be append or fail');
      const indexType = v.index === undefined ? undefined : v.index === 'time' ? 'date time' : v.index === 'depth' ? 'measured depth' : undefined;
      if (v.index !== undefined && !indexType) throw new Error('--index must be time or depth');
      const r = await importLas(client, { las, uidWell, uidWellbore, uid: v.uid, name: v.name, indexType, mnemonics: v.mnemonics?.split(',').map((m) => m.trim()).filter(Boolean), existing: v.existing as 'append' | 'fail' | undefined, dryRun: v['dry-run'] });
      if (!r.dryRun) audit({ action: r.created ? 'add' : 'update', store: url, storeUrl: url, objectType: 'log', uidWell, uidWellbore, uid: r.log.uid, ok: true, message: `LAS import of ${v.file}: ${r.rows} row(s), ${r.curves.length} curve(s)${r.created ? ', log created' : ''}` });
      if (v.json) print(r);
      else {
        process.stdout.write(`${r.dryRun ? 'would write' : 'wrote'} ${r.rows} row(s) into ${r.log.uid} (${r.log.name}), ${r.indexType}, ${r.created ? 'created' : `existing${r.curvesAdded.length ? `, added ${r.curvesAdded.join(', ')}` : ''}`}${r.endIndex ? `; end index ${r.endIndex}` : ''}\n`);
        for (const c of r.curves) process.stdout.write(`  ${c.mnemonic.padEnd(12)} ${c.unit.padEnd(10)} ${c.description ?? ''}\n`);
        for (const w of r.warnings) process.stdout.write(`  ! ${w}\n`);
      }
      return;
    }
    case 'explain': {
      const code = Number(need(positionals[1], '<code>'));
      process.stdout.write(`${await client.explain(code)}\n`);
      return;
    }
    case 'sync': {
      const file = need(v.config, '--config');
      const cfg = JSON.parse(readFileSync(file, 'utf8')) as SyncJobConfig;
      const clients = new Map<string, WitsmlClient>();
      const clientFor = (ref: StoreRef): WitsmlClient => {
        if (!isInlineStore(ref)) throw new Error('connectionId references need the daemon; CLI job files use inline "url" stores');
        const key = `${ref.url}|${ref.username ?? ''}`;
        let c = clients.get(key);
        if (!c) {
          c = new WitsmlClient({
            url: ref.url,
            username: ref.username,
            password: ref.password,
            insecureTls: ref.insecureTls,
            version: ref.version,
            transport: nodeTransport,
            onCall: v.trace ? (call) => process.stderr.write(`  [${ref.url}] ${call.operation} ${call.elapsedMs} ms → ${call.response ? `Result ${call.response.result}` : 'error'}\n`) : undefined,
          });
          clients.set(key, c);
        }
        return c;
      };
      const checkpoints = new JsonCheckpointStore(`${file.replace(/\.json$/i, '')}.checkpoints.json`);
      const runner = new SyncJobRunner(cfg, {
        clientFor,
        checkpoints,
        onEvent: (e) => {
          process.stderr.write(`${e.at} [${e.level}]${e.targetId ? ` ${e.targetId}` : ''} ${e.message}\n`);
          const w = e.data?.write as { type: string; uidWell?: string; uidWellbore?: string; uid?: string } | undefined;
          const t = cfg.targets.find((x) => x.id === e.targetId)?.store;
          if (w) audit({ action: 'add', store: t && isInlineStore(t) ? t.url : undefined, storeUrl: t && isInlineStore(t) ? t.url : undefined, objectType: w.type, uidWell: w.uidWell, uidWellbore: w.uidWellbore, uid: w.uid, ok: true, message: `${e.message} (cli sync "${cfg.name}")` });
        },
      });
      if (v.once) {
        await runner.runOnce();
        print(runner.status);
        return;
      }
      runner.start();
      process.stderr.write(`sync job "${cfg.name}" running — Ctrl+C to stop\n`);
      await new Promise<void>((resolve) => {
        const stop = () => void runner.stop().then(resolve);
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      print(runner.status);
      return;
    }
    default:
      process.stderr.write(`Unknown command "${command}"\n\n${HELP}`);
      process.exit(2);
  }
}

run()
  .catch((e: unknown) => {
    if (e instanceof WitsmlError) {
      process.stderr.write(`WITSML error ${e.code} from ${e.operation}: ${e.suppMsg || e.message}\n`);
    } else if (e instanceof HttpError) {
      process.stderr.write(`HTTP ${e.status}: ${e.message}\n`);
    } else if (e instanceof TransportError || e instanceof SoapFaultError) {
      process.stderr.write(`${e.name}: ${e.message}\n`);
    } else {
      process.stderr.write(`${(e as Error).stack ?? String(e)}\n`);
    }
    process.exitCode = 1;
  })
  // Drain keep-alive sockets instead of process.exit(): exiting with live handles trips a libuv assertion on Windows.
  .finally(() => closeNodeTransport());
