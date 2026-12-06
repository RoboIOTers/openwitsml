/**
 * What is running on this PC, for the picture both lab screens draw: the rig simulator's two feeds,
 * the two practice stores and OpenWITSML itself.
 *
 * Each program knows its own half exactly and finds the other half without talking to the other
 * program: the stores and OpenWITSML are asked over HTTP, the simulator leaves a small `now.json` in
 * its data folder whenever a feed starts or stops.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const APPDATA = process.env.APPDATA ?? homedir();
/** Data folders, installed program first, then the one used when run from source. */
const DIRS = {
  store: ['org.openwitsml.practicestore', 'openwitsml-practice-store'],
  sim: ['org.openwitsml.rigsimulator', 'openwitsml-rig-simulator'],
};
const STORES = {
  rig: { root: 'C:\\inetpub\\witsml-store', port: 8085 },
  town: { root: 'C:\\inetpub\\witsml-store-town', port: 8086 },
};
const APP_PORT = Number(process.env.OPENWITSML_PORT ?? 7391);

/** Every copy of a peer's file that parses: the installed program's and the from-source one's. */
function readPeer(kind, file) {
  const found = [];
  for (const dir of DIRS[kind]) {
    try {
      found.push(JSON.parse(readFileSync(join(APPDATA, dir, file), 'utf8')));
    } catch {
      /* not there */
    }
  }
  return found;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

async function answers(url, ms = 6000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    return r.ok ? r : null;
  } catch {
    return null;
  }
}

/** The simulator calls this whenever a feed starts or stops; `feeds` is { etp, wits } or null on exit. */
export function publishSim(dataDir, feeds) {
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'now.json'), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), ...(feeds ?? { etp: { running: false }, wits: { running: false } }) }));
  } catch {
    /* the picture is a convenience; never fail a start over it */
  }
}

/** The simulator's feeds as another program sees them. */
export function simPicture() {
  // Two simulators can be open (installed and from source): the one with a feed running is the one to show.
  const sims = readPeer('sim', 'now.json').filter((n) => alive(n.pid));
  const now = sims.find((n) => n.etp?.running || n.wits?.running) ?? sims[0];
  if (!now) return { etp: { running: false }, wits: { running: false } };
  return { etp: now.etp ?? { running: false }, wits: now.wits ?? { running: false } };
}

/** Both practice stores. `ports` is { rig, town }; without it the Practice Store's saved ports are used. */
export async function storesPicture(ports) {
  const saved = ports ?? readPeer('store', 'settings.json')[0] ?? {};
  const out = {};
  await Promise.all(
    Object.entries(STORES).map(async ([which, s]) => {
      const port = Number(saved[which]) || s.port;
      const soapUrl = `http://localhost:${port}/WitsmlStore.svc`;
      const up = await answers(soapUrl);
      out[which] = { state: up ? 'running' : existsSync(join(s.root, 'WitsmlStore.svc')) ? 'stopped' : 'absent', soapUrl, etpUrl: `ws://localhost:${port}/api/etp` };
    }),
  );
  return out;
}

/** OpenWITSML itself: its background service answers /health without a sign-in. */
export async function appPicture() {
  const r = await answers(`http://127.0.0.1:${APP_PORT}/health`, 1500);
  if (!r) return { running: false };
  const body = await r.json().catch(() => ({}));
  return body.service === 'openwitsml-daemon' ? { running: true, version: body.version } : { running: false };
}
