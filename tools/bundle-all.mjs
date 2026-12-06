#!/usr/bin/env node
/**
 * Builds the all-in-one setup: one .exe that carries the three installers and runs the ticked ones.
 *
 *   node tools/bundle-all.mjs [--version 0.2.0]
 *
 * It does not build the three installers; it wraps the ones already in release/:
 *
 *   release/<version>/OpenWITSML_<version>_x64-setup.exe                     node tools/release-desktop.mjs
 *   release/lab-<version>/OpenWITSML-Practice-Store_<version>_x64-setup.exe  pnpm package:lab
 *   release/lab-<version>/OpenWITSML-Rig-Simulator_<version>_x64-setup.exe   pnpm package:lab
 *
 * The result is release/<version>/OpenWITSML-All-in-One_<version>_x64-setup.exe. The script is
 * tools/installer/all-in-one.nsi; makensis is the copy Tauri downloads for its own NSIS bundles
 * (%LOCALAPPDATA%\tauri\NSIS), or the one on PATH.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const i = args.indexOf('--version');
const version = i >= 0 ? args[i + 1] : JSON.parse(readFileSync(join(root, 'apps', 'shell', 'src-tauri', 'tauri.conf.json'), 'utf8')).version;
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error(`--version must be x.y.z, got ${version}`);

const parts = {
  APP_SETUP: { file: join(root, 'release', version, `OpenWITSML_${version}_x64-setup.exe`), make: `node tools/release-desktop.mjs --version ${version}` },
  STORE_SETUP: { file: join(root, 'release', `lab-${version}`, `OpenWITSML-Practice-Store_${version}_x64-setup.exe`), make: 'pnpm package:lab' },
  SIM_SETUP: { file: join(root, 'release', `lab-${version}`, `OpenWITSML-Rig-Simulator_${version}_x64-setup.exe`), make: 'pnpm package:lab' },
};
const missing = Object.values(parts).filter((p) => !existsSync(p.file));
if (missing.length) {
  throw new Error(`Build the three installers first. Missing:\n${missing.map((p) => `  ${p.file}\n    (${p.make})`).join('\n')}`);
}

const local = join(process.env.LOCALAPPDATA ?? '', 'tauri', 'NSIS', 'makensis.exe');
const makensis = existsSync(local) ? local : 'makensis';
const outfile = join(root, 'release', version, `OpenWITSML-All-in-One_${version}_x64-setup.exe`);
const defines = {
  VERSION: version,
  OUTFILE: outfile,
  ICON: join(root, 'apps', 'shell', 'src-tauri', 'icons', 'icon.ico'),
  ...Object.fromEntries(Object.entries(parts).map(([k, p]) => [k, p.file])),
};

console.log(`==> All-in-one setup ${version}`);
const r = spawnSync(makensis, ['/V2', ...Object.entries(defines).map(([k, v]) => `/D${k}=${v}`), join(root, 'tools', 'installer', 'all-in-one.nsi')], { stdio: 'inherit' });
if (r.error) throw new Error(`makensis could not be started (${r.error.message}). Build the desktop installer once so Tauri downloads NSIS, or install NSIS 3.`);
if (r.status !== 0) throw new Error(`makensis failed (exit ${r.status})`);
console.log(`    ${outfile} (${(statSync(outfile).size / 1024 / 1024).toFixed(1)} MB)`);
