#!/usr/bin/env node
/**
 * Builds a signed desktop release and the update feed the installed apps poll.
 *
 *   node tools/release-desktop.mjs [--version 0.2.0] [--notes "What changed"] [--base-url URL]
 *
 * 1. --version sets the version in tauri.conf.json, Cargo.toml and apps/shell/package.json.
 * 2. Stages the daemon (tools/bundle-daemon.mjs) and runs `tauri build` with updater artifacts, signing
 *    every installer with the release key: OPENWITSML_UPDATER_KEY, else ~/.openwitsml-release/updater.key.
 *    The password, if the key has one, comes from TAURI_SIGNING_PRIVATE_KEY_PASSWORD.
 * 3. Copies the installers and their .sig files to release/<version>/ and writes latest.json there.
 *    Each platform entry points at <base-url>/<installer file>; the default base URL is this version's
 *    GitHub release, so publishing is: gh release create v<version> release/<version>/*
 *    For a company file server, pass --base-url https://server/openwitsml/<version> and copy the folder.
 *
 * Nothing is uploaded: publishing stays a separate, deliberate step.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const shell = join(root, 'apps', 'shell');
const tauriDir = join(shell, 'src-tauri');
const REPO = 'RoboIOTers/openwitsml';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const confPath = join(tauriDir, 'tauri.conf.json');
const conf = JSON.parse(readFileSync(confPath, 'utf8'));
const version = opt('version') ?? conf.version;
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`--version must be x.y.z, got ${version}`);

if (version !== conf.version) {
  // One version everywhere: packages, daemon, core User-Agent, shell, CHANGELOG.
  const r = spawnSync(process.execPath, [join(root, 'tools', 'set-version.mjs'), version], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('set-version failed');
}

const key = process.env.OPENWITSML_UPDATER_KEY ?? join(homedir(), '.openwitsml-release', 'updater.key');
if (!existsSync(key)) throw new Error(`Release key not found at ${key}. Generate one with: pnpm --filter @openwitsml/shell exec tauri signer generate -w "${key}"`);

const run = (cmd, cmdArgs, cwd, env = {}) => {
  console.log(`\n==> ${cmd} ${cmdArgs.join(' ')}`);
  const r = spawnSync(cmd, cmdArgs, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, PATH: `${join(homedir(), '.cargo', 'bin')}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`, ...env },
  });
  if (r.status !== 0) throw new Error(`${cmd} failed (exit ${r.status})`);
};

run('node', [join(root, 'tools', 'bundle-daemon.mjs')], root);
// JSON for --config, quoted for the Windows shell.
const extra = JSON.stringify({ bundle: { createUpdaterArtifacts: true } });
run('pnpm', ['exec', 'tauri', 'build', '--config', process.platform === 'win32' ? `"${extra.replace(/"/g, '\\"')}"` : `'${extra}'`], shell, {
  TAURI_SIGNING_PRIVATE_KEY: key,
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '',
});

const bundle = join(tauriDir, 'target', 'release', 'bundle');
const out = join(root, 'release', version);
mkdirSync(out, { recursive: true });
const baseUrl = (opt('base-url') ?? `https://github.com/${REPO}/releases/download/v${version}`).replace(/\/$/, '');

/** latest.json platform keys: the updater prefers the entry for the installer type it was installed with. */
const KINDS = [
  { dir: 'nsis', key: 'windows-x86_64-nsis', match: (f) => f.endsWith(`_${version}_x64-setup.exe`) },
  { dir: 'msi', key: 'windows-x86_64-msi', match: (f) => f.endsWith(`_${version}_x64_en-US.msi`) },
];
const platforms = {};
for (const kind of KINDS) {
  const dir = join(bundle, kind.dir);
  const file = existsSync(dir) ? readdirSync(dir).find(kind.match) : undefined;
  if (!file) throw new Error(`No ${kind.dir} installer for ${version} in ${dir}`);
  if (!existsSync(join(dir, `${file}.sig`))) throw new Error(`${file}.sig missing: was the build signed?`);
  copyFileSync(join(dir, file), join(out, file));
  copyFileSync(join(dir, `${file}.sig`), join(out, `${file}.sig`));
  platforms[kind.key] = { signature: readFileSync(join(dir, `${file}.sig`), 'utf8').trim(), url: `${baseUrl}/${encodeURIComponent(file)}` };
}
// A plain key too, for updaters that look only for <os>-<arch>: the per-user installer.
platforms['windows-x86_64'] = platforms['windows-x86_64-nsis'];

const manifest = { version, notes: opt('notes') ?? '', pub_date: new Date().toISOString(), platforms };
writeFileSync(join(out, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');

console.log(`\nRelease ${version} in ${out}:`);
for (const f of readdirSync(out)) console.log(`  ${f}`);
console.log(`\nTo publish on GitHub:  gh release create v${version} ${join('release', version, '*')} --title "OpenWITSML ${version}"`);
