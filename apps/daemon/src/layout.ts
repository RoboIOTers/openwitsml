/**
 * What is running on this PC beside the daemon, for the Layout tab: the two practice stores and the
 * rig simulator's two feeds (docs/LAB.md). The Practice Store and Rig Simulator windows draw the same
 * picture from the same sources (apps/lab/src/peers.mjs):
 *
 *   stores      asked over HTTP on the ports the Practice Store saved (8085 and 8086 by default)
 *   simulator   the `now.json` it keeps in its settings folder while a feed runs
 *
 * Nothing here is needed on a real job; with none of it installed every box reads "not running".
 * A daemon installed as a Windows service runs under another account and does not see the
 * simulator's folder, so there the two simulator boxes always read "not running".
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface LabStore {
  state: 'running' | 'stopped' | 'absent';
  soapUrl: string;
  etpUrl: string;
}
export interface LabPicture {
  etp: { running: boolean; url?: string; well?: string; mirror?: boolean };
  wits: { running: boolean; mode?: 'server' | 'client' | 'udp'; address?: string };
  rig: LabStore;
  town: LabStore;
}

export interface LabPictureOptions {
  /** %APPDATA%; a test points it at a temporary folder. */
  appData?: string;
  /** True when the address answers 200. */
  answers?: (url: string) => Promise<boolean>;
  /** Where a store's files would be, to tell "stopped" from "not installed". */
  installed?: (which: 'rig' | 'town') => boolean;
}

/** Data folders: the installed program's first, then the one used when run from source. */
const DIRS = {
  store: ['org.openwitsml.practicestore', 'openwitsml-practice-store'],
  sim: ['org.openwitsml.rigsimulator', 'openwitsml-rig-simulator'],
};
const STORES = {
  rig: { root: 'C:\\inetpub\\witsml-store', port: 8085 },
  town: { root: 'C:\\inetpub\\witsml-store-town', port: 8086 },
} as const;

function readAll(appData: string, kind: keyof typeof DIRS, file: string): Array<Record<string, unknown>> {
  const found: Array<Record<string, unknown>> = [];
  for (const dir of DIRS[kind]) {
    try {
      found.push(JSON.parse(readFileSync(join(appData, dir, file), 'utf8')) as Record<string, unknown>);
    } catch {
      /* not there */
    }
  }
  return found;
}

function alive(pid: unknown): boolean {
  if (typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function httpAnswers(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(6000) })).ok;
  } catch {
    return false;
  }
}

export async function labPicture(opts: LabPictureOptions = {}): Promise<LabPicture> {
  const appData = opts.appData ?? process.env.APPDATA ?? homedir();
  const answers = opts.answers ?? httpAnswers;
  const installed = opts.installed ?? ((which) => existsSync(join(STORES[which].root, 'WitsmlStore.svc')));

  const ports = readAll(appData, 'store', 'settings.json')[0] ?? {};
  const store = async (which: 'rig' | 'town'): Promise<LabStore> => {
    const port = Number(ports[which]) || STORES[which].port;
    const soapUrl = `http://localhost:${port}/WitsmlStore.svc`;
    const state = (await answers(soapUrl)) ? 'running' : installed(which) ? 'stopped' : 'absent';
    return { state, soapUrl, etpUrl: `ws://localhost:${port}/api/etp` };
  };
  const [rig, town] = await Promise.all([store('rig'), store('town')]);

  // Two simulators can be open (installed and from source): the one with a feed running is the one to show.
  const sims = readAll(appData, 'sim', 'now.json').filter((n) => alive(n.pid));
  const feeding = (n: Record<string, unknown>): boolean => Boolean((n.etp as { running?: boolean } | undefined)?.running || (n.wits as { running?: boolean } | undefined)?.running);
  const now = sims.find(feeding) ?? sims[0];
  const off = { running: false };
  return {
    etp: (now?.etp as LabPicture['etp'] | undefined) ?? off,
    wits: (now?.wits as LabPicture['wits'] | undefined) ?? off,
    rig,
    town,
  };
}
