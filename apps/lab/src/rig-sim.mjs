/**
 * OpenWITSML Rig Simulator: a window around the two simulators in tools/.
 *
 *   ETP 1.2 rig   tools/etp12-sim.mjs  a drilling rig model pushed over ETP 1.2, optionally written
 *                                      into a WITSML SOAP store as well, or a replay of a stored log
 *   WITS0 feed    tools/wits-sim.mjs   record 1 once a second over TCP or UDP
 *
 * Each runs as its own process, started and stopped from the screen. They print one `@status {json}`
 * line a second, which is what the screen shows.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { WitsmlClient } from '@openwitsml/core';
import { nodeTransport } from '@openwitsml/core/node';
import { asset, startHost, UserError } from './host.mjs';
import { appPicture, publishSim, storesPicture } from './peers.mjs';
import { cleanCurves, defaultCurves, RIG_CURVES, UNIT_CHOICES } from '../../../tools/sim-curves.mjs';

const uiDir = asset(import.meta.url, 'ui', '../ui/sim');
const etpSim = asset(import.meta.url, 'etp12-sim.mjs', '../../../tools/etp12-sim.mjs');
const witsSim = asset(import.meta.url, 'wits-sim.mjs', '../../../tools/wits-sim.mjs');
const dataDir = process.env.LAB_DATA_DIR || join(process.env.APPDATA ?? homedir(), 'openwitsml-rig-simulator');

// ---------------------------------------------------------------------------------------- settings
const DEFAULTS = {
  etp: {
    port: 7412,
    lan: false,
    user: '',
    pass: '',
    source: 'model', // 'model' = the rig model, 'replay' = a log read from a store
    well: 'Noor-SIM-1',
    wellbore: 'Noor-SIM-1-WB1',
    log: 'TIME-SIM',
    wellName: '',
    wellboreName: '',
    logName: '',
    // null = every curve of the rig model under its own name and unit
    curves: null,
    interval: 1,
    historyMinutes: 30,
    startDepth: 2450,
    channels: 19,
    uris: 'both',
    seed: 1,
    mirror: false,
    storeUrl: 'http://localhost:8085/WitsmlStore.svc',
    storeUser: '',
    storePass: '',
  },
  wits: { mode: 'server', port: 7400, target: '127.0.0.1:7401', interval: 1000, startDepth: 1250 },
};
const settingsFile = join(dataDir, 'settings.json');
const curvesFile = join(dataDir, 'curves.json');
function loadSettings() {
  try {
    const s = JSON.parse(readFileSync(settingsFile, 'utf8'));
    return { etp: { ...DEFAULTS.etp, ...s.etp }, wits: { ...DEFAULTS.wits, ...s.wits } };
  } catch {
    return structuredClone(DEFAULTS);
  }
}
let settings = loadSettings();
function saveSettings() {
  mkdirSync(dataDir, { recursive: true });
  // Passwords are for practice stores on this PC; they are kept so the form is filled next time.
  writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const int = (v, lo, hi, what) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new UserError(`${what} must be a whole number from ${lo} to ${hi}.`);
  return n;
};
const num = (v, lo, hi, what) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) throw new UserError(`${what} must be a number from ${lo} to ${hi}.`);
  return n;
};
const hostPort = (v, what) => {
  const m = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(String(v).trim());
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) throw new UserError(`${what} must look like 127.0.0.1:7401.`);
  return `${m[1]}:${Number(m[2])}`;
};
const httpUrl = (v, what) => {
  const s = String(v ?? '').trim();
  if (!/^https?:\/\/\S+$/i.test(s)) throw new UserError(`${what} must start with http:// or https://.`);
  return s;
};

const shownName = (v, what) => {
  const s = String(v ?? '').trim();
  if (s.length > 64 || /[<>&"\u0000-\u001f]/.test(s)) throw new UserError(`${what} is up to 64 characters, without < > & or quotes.`);
  return s;
};
const userCurves = (list) => {
  try {
    return cleanCurves(list);
  } catch (e) {
    throw new UserError(e.message);
  }
};

function cleanEtp(b) {
  const e = { ...settings.etp, ...b };
  for (const k of ['well', 'wellbore', 'log']) if (!NAME.test(String(e[k]))) throw new UserError(`The ${k} uid is 1 to 64 letters, digits, dots, dashes or underscores.`);
  if (!['model', 'replay'].includes(e.source)) throw new UserError('Unknown source');
  if (!['both', 'witsml14', 'witsml21'].includes(e.uris)) throw new UserError('Unknown address style');
  const out = {
    port: int(e.port, 1024, 65535, 'The ETP port'),
    lan: Boolean(e.lan),
    user: String(e.user ?? '').trim(),
    pass: String(e.pass ?? ''),
    source: e.source,
    well: e.well,
    wellbore: e.wellbore,
    log: e.log,
    interval: num(e.interval, 0.1, 60, 'Seconds per row'),
    historyMinutes: int(e.historyMinutes, 1, 720, 'History'),
    startDepth: num(e.startDepth, 0, 12000, 'Start depth'),
    channels: 19,
    wellName: shownName(e.wellName, 'The well name'),
    wellboreName: shownName(e.wellboreName, 'The wellbore name'),
    logName: shownName(e.logName, 'The log name'),
    curves: e.curves ? userCurves(e.curves) : null,
    uris: e.uris,
    seed: int(e.seed, 1, 999999, 'Seed'),
    mirror: Boolean(e.mirror),
    storeUrl: String(e.storeUrl ?? '').trim(),
    storeUser: String(e.storeUser ?? '').trim(),
    storePass: String(e.storePass ?? ''),
  };
  if (out.mirror || out.source === 'replay') out.storeUrl = httpUrl(out.storeUrl, 'The WITSML store address');
  if (out.source === 'replay' && out.mirror) throw new UserError('A replay reads from the store; it cannot also write the same log back into it. Untick "also write into a WITSML store".');
  return out;
}

function cleanWits(b) {
  const w = { ...settings.wits, ...b };
  if (!['server', 'client', 'udp'].includes(w.mode)) throw new UserError('Unknown WITS0 mode');
  return {
    mode: w.mode,
    port: int(w.port, 1024, 65535, 'The WITS0 port'),
    target: w.mode === 'server' ? String(w.target ?? '') : hostPort(w.target, 'The receiver address'),
    interval: int(w.interval, 100, 60000, 'Milliseconds per record'),
    startDepth: num(w.startDepth, 0, 12000, 'Start depth'),
  };
}

// --------------------------------------------------------------------------------------- processes
/** One simulator process and what it last said. */
function runner(name) {
  return { name, child: null, running: false, startedAt: null, status: null, log: [], error: null, describe: null };
}
const etp = runner('ETP 1.2 rig');
const wits = runner('WITS0 feed');

function start(r, script, args, describe) {
  if (r.running) throw new UserError(`The ${r.name} is already running.`, 409);
  r.log = [];
  r.status = null;
  r.error = null;
  r.describe = describe;
  const child = spawn(process.execPath, [script, ...args, '--status'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, OPENWITSML_EXIT_WITH_STDIN: '1' } });
  r.child = child;
  r.running = true;
  r.startedAt = new Date().toISOString();
  publish();
  let buf = '';
  const take = (chunk) => {
    buf += chunk.toString('utf8');
    let cut;
    while ((cut = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, cut).replace(/\r$/, '');
      buf = buf.slice(cut + 1);
      if (line.startsWith('@status ')) {
        try {
          r.status = JSON.parse(line.slice(8));
        } catch {
          /* a torn line */
        }
      } else if (line.trim()) {
        r.log.push(line);
        if (r.log.length > 200) r.log.splice(0, r.log.length - 200);
      }
    }
  };
  child.stdout.on('data', take);
  child.stderr.on('data', take);
  child.on('error', (e) => {
    r.running = false;
    r.error = `Could not start: ${e.message}`;
    publish();
  });
  child.on('exit', (code) => {
    r.running = false;
    r.child = null;
    if (code && !r.stopping) r.error = explain(r.log) ?? `It stopped by itself (exit code ${code}). See the messages below.`;
    r.stopping = false;
    publish();
  });
}

/** Turns the usual start-up failures into a sentence. */
function explain(log) {
  const text = log.join('\n');
  if (/EADDRINUSE/.test(text)) return 'That port is already in use. Another simulator may still be running, or pick another port.';
  if (/ECONNREFUSED|fetch failed|ENOTFOUND/.test(text)) return 'The WITSML store did not answer. Check its address and that it is running.';
  if (/curves changed: /.test(text)) return 'The store already holds this log with other curves. Give the log a new uid (for example TIME-SIM-2), or untick "Also write the rows into a WITSML store".';
  if (/not found in /.test(text)) return 'That log is not in the store. Check the well, wellbore and log uids.';
  if (/EACCES/.test(text)) return 'Windows did not allow that port. Pick a port above 1024.';
  return null;
}

function stop(r) {
  if (!r.child) return;
  r.stopping = true;
  // Closing stdin lets the simulator flush what it holds and leave; the kill is the fallback.
  const child = r.child;
  try {
    child.stdin.end();
  } catch {
    /* already gone */
  }
  setTimeout(() => {
    if (!child.killed && child.exitCode === null) child.kill();
  }, 3000).unref();
}

function etpArgs(e) {
  const a = ['--port', e.port, '--host', e.lan ? '0.0.0.0' : '127.0.0.1', '--interval', e.interval, '--rows', Math.max(1, Math.round((e.historyMinutes * 60) / e.interval)), '--well', e.well, '--wellbore', e.wellbore, '--log', e.log, '--uris', e.uris];
  for (const [flag, name] of [['--well-name', e.wellName], ['--wellbore-name', e.wellboreName], ['--log-name', e.logName]]) if (name) a.push(flag, name);
  if (e.user) a.push('--user', e.user, '--pass', e.pass);
  if (e.source === 'replay') {
    a.push('--from-url', e.storeUrl);
    if (e.storeUser) a.push('--from-user', e.storeUser, '--from-pass', e.storePass);
    else a.push('--from-user', 'practice', '--from-pass', 'practice');
  } else {
    a.push('--start-depth', e.startDepth, '--seed', e.seed);
    if (e.curves) {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(curvesFile, JSON.stringify(e.curves));
      a.push('--curves', curvesFile);
    }
    if (e.mirror) a.push('--to-url', e.storeUrl, '--to-user', e.storeUser || 'practice', '--to-pass', e.storeUser ? e.storePass : 'practice');
  }
  return a.map(String);
}

function witsArgs(w) {
  const a = ['--interval', w.interval, '--start-depth', w.startDepth];
  if (w.mode === 'server') a.push('--port', w.port);
  else if (w.mode === 'client') a.push('--connect', w.target);
  else a.push('--udp', w.target);
  return a.map(String);
}

/** The two feeds as the "what is running" picture shows them; also left in now.json for the Practice Store. */
const feeds = () => ({
  etp: etp.running && etp.describe ? { running: true, url: etp.describe.url.replace('<this PC>', '127.0.0.1'), well: etp.describe.well, mirror: Boolean(etp.describe.mirror) } : { running: false },
  wits: wits.running && wits.describe ? { running: true, mode: wits.describe.mode, address: wits.describe.mode === 'server' ? `127.0.0.1:${wits.describe.port}` : wits.describe.target } : { running: false },
});
const publish = () => publishSim(dataDir, feeds());

const view = (r) => ({ running: r.running, startedAt: r.startedAt, status: r.status, error: r.error, describe: r.describe, log: r.log.slice(-60) });

// -------------------------------------------------------------------------------------------- routes
const routes = {
  'GET /api/layout': async () => {
    const [stores, app] = await Promise.all([storesPicture(), appPicture()]);
    return { ...feeds(), ...stores, app };
  },

  'GET /api/state': () => ({ settings, defaults: DEFAULTS, model: { curves: RIG_CURVES.map(([signal, unit, description]) => ({ signal, unit, description, units: Object.keys(UNIT_CHOICES[unit]) })), all: defaultCurves() }, etp: view(etp), wits: view(wits) }),

  'POST /api/etp/start': (b) => {
    const e = cleanEtp(b);
    settings.etp = e;
    saveSettings();
    const shown = e.lan ? '<this PC>' : '127.0.0.1';
    start(etp, etpSim, etpArgs(e), { url: `ws://${shown}:${e.port}/`, well: e.well, wellbore: e.wellbore, log: e.log, uris: e.uris, mirror: e.mirror && e.source === 'model' ? e.storeUrl : null, source: e.source, lan: e.lan });
    return view(etp);
  },
  'POST /api/etp/stop': () => {
    stop(etp);
    return view(etp);
  },

  'POST /api/wits/start': (b) => {
    const w = cleanWits(b);
    settings.wits = w;
    saveSettings();
    start(wits, witsSim, witsArgs(w), { mode: w.mode, port: w.port, target: w.target });
    return view(wits);
  },
  'POST /api/wits/stop': () => {
    stop(wits);
    return view(wits);
  },

  'POST /api/test-store': async (b) => {
    const url = httpUrl(b.url, 'The WITSML store address');
    const client = new WitsmlClient({ url, username: b.user || 'practice', password: b.user ? (b.pass ?? '') : 'practice', transport: nodeTransport, timeoutMs: 20_000 });
    try {
      const info = await client.connect();
      return { ok: true, version: info.version };
    } catch (e) {
      throw new UserError(`The store did not answer as a WITSML store: ${e instanceof Error ? e.message : e}`, 502);
    }
  },

  'POST /api/reset': () => {
    settings = structuredClone(DEFAULTS);
    saveSettings();
    return settings;
  },
};

publish();
await startHost({
  uiDir,
  routes,
  onExit: () => {
    for (const r of [etp, wits]) r.child?.kill();
    publishSim(dataDir, null);
  },
});
