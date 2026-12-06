/**
 * OpenWITSML Practice Store: installs and looks after a local PDS WITSMLstudio Store.
 *
 * Everything that changes Windows (IIS, MongoDB, the web site) runs as a PowerShell script with
 * administrator rights, after Windows asks the person for permission. This server itself has no such
 * rights: it shows what is installed, tails the script's log, and talks WITSML to the store to load a
 * sample well or make an empty one.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { newObjectTemplate, WitsmlClient } from '@openwitsml/core';
import { nodeTransport } from '@openwitsml/core/node';
import { asset, openInBrowser, startHost, UserError } from './host.mjs';
import { appPicture, simPicture, storesPicture } from './peers.mjs';

const uiDir = asset(import.meta.url, 'ui', '../ui/store');
const scriptsDir = asset(import.meta.url, 'scripts', '../scripts');
const toolsDir = asset(import.meta.url, 'scripts', '../../../tools');
const seedDir = asset(import.meta.url, 'seed', '../../../examples/seed');
const dataDir = process.env.LAB_DATA_DIR || join(process.env.APPDATA ?? homedir(), 'openwitsml-practice-store');
const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/** The two stores this program knows: the rig one, and an optional second one to play "town". */
const STORES = {
  rig: { label: 'Rig store', siteName: 'WitsmlStore', siteRoot: 'C:\\inetpub\\witsml-store', database: 'WitsmlStore', defaultPort: 8085 },
  town: { label: 'Town store', siteName: 'WitsmlStoreTown', siteRoot: 'C:\\inetpub\\witsml-store-town', database: 'WitsmlStoreTown', defaultPort: 8086 },
};
const storeOf = (which) => STORES[which] ?? (() => { throw new UserError(`Unknown store "${which}"`); })();

// ---------------------------------------------------------------------------------------- settings
const settingsFile = join(dataDir, 'settings.json');
function loadSettings() {
  try {
    const s = JSON.parse(readFileSync(settingsFile, 'utf8'));
    return { rig: validPort(s.rig) ?? STORES.rig.defaultPort, town: validPort(s.town) ?? STORES.town.defaultPort };
  } catch {
    return { rig: STORES.rig.defaultPort, town: STORES.town.defaultPort };
  }
}
function validPort(p) {
  const n = Number(p);
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : undefined;
}
let settings = loadSettings();
function saveSettings() {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
}
const soapUrl = (which) => `http://localhost:${settings[which]}/WitsmlStore.svc`;
const etpUrl = (which) => `ws://localhost:${settings[which]}/api/etp`;

// ------------------------------------------------------------------------------------------ status
async function probe(which) {
  const started = Date.now();
  try {
    const r = await fetch(soapUrl(which), { signal: AbortSignal.timeout(6000) });
    return { status: r.status, ms: Date.now() - started };
  } catch (e) {
    const code = e?.cause?.code ?? e?.name ?? 'error';
    return { status: 0, ms: Date.now() - started, reason: code === 'TimeoutError' ? 'timeout' : code === 'ECONNREFUSED' ? 'refused' : String(code) };
  }
}

function mongoStatus() {
  const q = spawnSync('sc.exe', ['query', 'MongoDB'], { encoding: 'utf8', windowsHide: true });
  const state = /STATE\s*:\s*\d+\s+(\w+)/.exec(q.stdout ?? '')?.[1];
  let version;
  try {
    version = readdirSync('C:\\Program Files\\MongoDB\\Server')
      .filter((d) => existsSync(join('C:\\Program Files\\MongoDB\\Server', d, 'bin', 'mongod.exe')))
      .sort()
      .pop();
  } catch {
    /* not installed */
  }
  const major = version ? Number(version.split('.')[0]) : undefined;
  return { installed: Boolean(state), running: state === 'RUNNING', state: state ?? 'not installed', version, tooNew: major !== undefined && major >= 6 };
}

/** winget is an "app execution alias": it is listed in the folder, but a plain existence check fails on it. */
function hasWinget() {
  try {
    return readdirSync(join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps')).some((f) => f.toLowerCase() === 'winget.exe');
  } catch {
    return false;
  }
}

async function status() {
  const out = { settings, mongo: mongoStatus(), winget: hasWinget(), stores: {}, job: jobView() };
  await Promise.all(
    Object.keys(STORES).map(async (which) => {
      const s = STORES[which];
      const installed = existsSync(join(s.siteRoot, 'WitsmlStore.svc'));
      const http = await probe(which);
      out.stores[which] = {
        label: s.label,
        installed,
        port: settings[which],
        soapUrl: soapUrl(which),
        etpUrl: etpUrl(which),
        http,
        // 200 = serving. Refused while installed = stopped. Anything else while installed = broken or still starting.
        state: http.status === 200 ? 'running' : !installed ? (http.status ? 'port-in-use' : 'absent') : http.reason === 'refused' ? 'stopped' : http.reason === 'timeout' ? 'starting' : 'failing',
      };
    }),
  );
  return out;
}

// ------------------------------------------------------------------------- administrator-rights jobs
/** One job at a time: { title, logFile, startedAt, done, outcome } */
let job = null;

function readLog(file) {
  try {
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return '';
  }
}

function jobView() {
  if (!job) return null;
  const text = readLog(job.logFile);
  const exit = /^@@EXIT (\d+)\s*$/m.exec(text);
  if (exit && !job.done) finish(Number(exit[1]) === 0 ? 'ok' : 'failed');
  const lines = text.split(/\r?\n/).filter((l) => !l.startsWith('@@EXIT'));
  return {
    title: job.title,
    startedAt: job.startedAt,
    done: job.done,
    outcome: job.outcome,
    restartNeeded: /restart is needed/i.test(text),
    log: lines.slice(-300).join('\n').trim(),
  };
}

function finish(outcome) {
  if (!job || job.done) return;
  job.done = true;
  job.outcome = outcome;
}

/** Runs one of the shipped PowerShell scripts with administrator rights; Windows asks for permission first. */
function runElevated(title, script, params = {}) {
  if (job && !job.done) throw new UserError(`"${job.title}" is still running. Wait for it to finish.`, 409);
  if (!existsSync(script)) throw new UserError(`A file of this program is missing: ${script}. Install it again.`, 500);
  const dir = join(tmpdir(), 'openwitsml-practice-store');
  mkdirSync(dir, { recursive: true });
  const logFile = join(dir, `job-${Date.now()}.log`);
  writeFileSync(logFile, '');
  const b64 = Buffer.from(JSON.stringify(params), 'utf8').toString('base64');
  const child = spawn(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(scriptsDir, 'run-elevated.ps1'), '-Script', script, '-LogFile', logFile, '-ParamsB64', b64], { windowsHide: true, stdio: 'ignore' });
  job = { title, logFile, startedAt: new Date().toISOString(), done: false, outcome: null };
  const mine = job;
  child.on('error', (e) => {
    writeFileSync(logFile, `Could not start PowerShell: ${e.message}\n`, { flag: 'a' });
    if (job === mine) finish('failed');
  });
  child.on('exit', (code) => {
    if (job !== mine || mine.done) return;
    // The script writes its own @@EXIT line; this covers the cases where it never got to run.
    const text = readLog(logFile);
    const exit = /^@@EXIT (\d+)\s*$/m.exec(text);
    finish(exit ? (Number(exit[1]) === 0 ? 'ok' : 'failed') : code === 2 ? 'declined' : 'failed');
  });
  return jobView();
}

// -------------------------------------------------------------------------------------------- WITSML
function clientFor(which) {
  storeOf(which);
  // The practice store takes any name and password; it only wants some.
  return new WitsmlClient({ url: soapUrl(which), username: 'practice', password: 'practice', transport: nodeTransport, timeoutMs: 60_000 });
}

/** Sample documents in loading order (parents first). `update` documents change an object that is already there. */
const SAMPLES = {
  'noor-01': {
    title: 'Sample well Noor-01',
    detail: 'One well and wellbore with a time log, two depth logs, two surveys and two mud logs.',
    files: [
      ['well', 'well.xml'],
      ['wellbore', 'wellbore.xml'],
      ['log', 'log-time.xml'],
      ['log', 'log-depth.xml'],
      ['log', 'log-depth-feet.xml'],
      ['trajectory', 'trajectory.xml'],
      ['trajectory', 'trajectory-directional.xml'],
      ['mudLog', 'mudlog.xml'],
      ['mudLog', 'mudlog-section.xml'],
    ],
  },
  'noor-02': {
    title: 'Offset well Noor-02',
    detail: 'A second well on the same pad, for the 3D view and the anti-collision check. Needs Noor-01.',
    files: [
      ['well', 'well-location.xml', 'update'],
      ['well', 'offset-well.xml'],
      ['wellbore', 'offset-wellbore.xml'],
      ['trajectory', 'offset-trajectory.xml'],
    ],
  },
};

async function loadSamples(which, sets) {
  const client = clientFor(which);
  await client.connect();
  const results = [];
  for (const key of sets) {
    const sample = SAMPLES[key];
    if (!sample) throw new UserError(`Unknown sample "${key}"`);
    for (const [type, file, mode] of sample.files) {
      const xml = readFileSync(join(seedDir, file), 'utf8');
      const r = mode === 'update' ? await client.updateInStore(type, xml, undefined, { throwOnError: false }) : await client.addToStore(type, xml, undefined, { throwOnError: false });
      // -405: the uid is already in the store. That is what a second press of the button should find.
      results.push({ file, type, result: r.result, outcome: r.result >= 1 ? (mode === 'update' ? 'updated' : 'added') : r.result === -405 ? 'already there' : 'failed', message: r.result < 1 && r.result !== -405 ? (r.suppMsgOut ?? '') : undefined });
    }
  }
  return { results, failed: results.filter((r) => r.outcome === 'failed').length };
}

async function listWells(which) {
  const client = clientFor(which);
  const info = await client.connect();
  const wells = (await client.getWells()).slice(0, 200);
  const rows = [];
  for (const w of wells) {
    const wellbores = await client.listObjects('wellbore', { uidWell: w.uid }).catch(() => []);
    rows.push({ uid: w.uid, name: w.name ?? '', status: w.statusWell ?? '', wellbores: wellbores.map((b) => ({ uid: b.uid, name: b.name ?? '' })) });
  }
  return { version: info.version, wells: rows };
}

const UID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
async function createWell(which, b) {
  const uid = String(b.uid ?? '').trim();
  const wellbore = String(b.wellboreUid ?? '').trim() || `${uid}-WB1`;
  if (!UID.test(uid) || !UID.test(wellbore)) throw new UserError('A uid is 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.');
  const name = String(b.name ?? '').trim() || uid;
  const wellboreName = String(b.wellboreName ?? '').trim() || wellbore;
  const client = clientFor(which);
  const info = await client.connect();
  const add = async (type, xml) => {
    const r = await client.addToStore(type, xml, undefined, { throwOnError: false });
    if (r.result === -405) return 'already there';
    if (r.result < 1) throw new UserError(`The store refused the ${type}: ${r.result} ${r.suppMsgOut ?? ''}`.trim(), 502);
    return 'added';
  };
  const well = await add('well', newObjectTemplate(info.version, 'well', { uid, name }));
  const wb = await add('wellbore', newObjectTemplate(info.version, 'wellbore', { uidWell: uid, nameWell: name, uid: wellbore, name: wellboreName }));
  return { well: { uid, outcome: well }, wellbore: { uid: wellbore, outcome: wb } };
}

// -------------------------------------------------------------------------------------------- routes
const routes = {
  'GET /api/status': () => status(),
  'GET /api/layout': async () => {
    const [stores, app] = await Promise.all([storesPicture(settings), appPicture()]);
    return { ...simPicture(), ...stores, app };
  },
  'GET /api/samples': () => Object.entries(SAMPLES).map(([key, s]) => ({ key, title: s.title, detail: s.detail })),

  'POST /api/settings': (b) => {
    for (const which of Object.keys(STORES)) {
      if (b[which] === undefined) continue;
      const p = validPort(b[which]);
      if (!p) throw new UserError('A port is a whole number from 1024 to 65535.');
      settings[which] = p;
    }
    if (settings.rig === settings.town) throw new UserError('The two stores need different ports.');
    saveSettings();
    return settings;
  },

  'POST /api/install': (b) => {
    const which = b.which ?? 'rig';
    const s = storeOf(which);
    if (which === 'town') {
      if (!existsSync(join(STORES.rig.siteRoot, 'WitsmlStore.svc'))) throw new UserError('Install the rig store first: the town store is a copy of it.');
      return runElevated('Add the town store', join(toolsDir, 'add-pds-town-site.ps1'), { Port: settings.town, SiteName: s.siteName, SiteRoot: s.siteRoot, SourceRoot: STORES.rig.siteRoot, MongoUri: `mongodb://localhost:27017/${s.database}` });
    }
    return runElevated('Install the rig store', join(toolsDir, 'setup-pds-store.ps1'), { Port: settings.rig, SiteName: s.siteName, SiteRoot: s.siteRoot, MongoUri: `mongodb://localhost:27017/${s.database}` });
  },

  'POST /api/control': (b) => {
    const s = storeOf(b.which);
    if (!['start', 'stop', 'restart'].includes(b.action)) throw new UserError('Unknown action');
    const verb = { start: 'Start', stop: 'Stop', restart: 'Restart' }[b.action];
    return runElevated(`${verb} the ${s.label.toLowerCase()}`, join(scriptsDir, 'store-control.ps1'), { Action: b.action, SiteName: s.siteName });
  },

  'POST /api/remove': (b) => {
    const s = storeOf(b.which);
    if (b.which === 'rig' && existsSync(join(STORES.town.siteRoot, 'WitsmlStore.svc'))) throw new UserError('Remove the town store first.');
    return runElevated(`Remove the ${s.label.toLowerCase()}`, join(scriptsDir, 'remove-pds-store.ps1'), { SiteName: s.siteName, SiteRoot: s.siteRoot, Database: s.database, DropData: Boolean(b.dropData) });
  },

  'POST /api/fix-mongo': () => runElevated('Replace MongoDB with version 4.4', join(toolsDir, 'fix-mongodb-for-pds.ps1'), { AppPool: STORES.rig.siteName }),

  'POST /api/job/clear': () => {
    if (job?.done) job = null;
    return { ok: true };
  },

  'POST /api/seed': (b) => loadSamples(b.which ?? 'rig', Array.isArray(b.sets) && b.sets.length ? b.sets : ['noor-01']),
  'GET /api/wells': (_b, q) => listWells(q.get('which') ?? 'rig'),
  'POST /api/well': (b) => createWell(b.which ?? 'rig', b),
  'POST /api/open': (b) => {
    openInBrowser(soapUrl(storeOf(b.which) && b.which));
    return { ok: true };
  },
};

await startHost({ uiDir, routes });
