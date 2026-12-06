#!/usr/bin/env node
/**
 * Builds the installers of the two lab programs (apps/lab):
 *
 *   OpenWITSML Practice Store   installs and runs a local PDS WITSMLstudio Store
 *   OpenWITSML Rig Simulator    a drilling rig over ETP 1.2 and a WITS0 feed
 *
 * Both use the same window host (apps/lab/src-tauri), built once per program with that program's
 * files staged in src-tauri/resources/:
 *
 *   node/node.exe        the Node runtime this build ran on
 *   app/server.mjs       the program's server and every package it uses, in one file
 *   app/ui/              its screen, with apps/desktop/src/tokens.css as ui/tokens.css
 *   app/scripts, seed    (store) the PowerShell scripts and the sample wells
 *   app/*-sim.mjs        (simulator) the two simulators from tools/, each in one file
 *
 * Run `pnpm build` first. Usage: node tools/bundle-lab.mjs [store|sim|all] [--stage-only]
 * The installers land in release/lab-<version>/.
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lab = join(root, 'apps', 'lab');
const tauriDir = join(lab, 'src-tauri');
const out = join(tauriDir, 'resources');
const version = JSON.parse(readFileSync(join(tauriDir, 'tauri.conf.json'), 'utf8')).version;

const args = process.argv.slice(2);
const stageOnly = args.includes('--stage-only');
const which = args.find((a) => !a.startsWith('--')) ?? 'all';
const PROGRAMS = {
  store: { entry: 'store-manager.mjs', ui: 'store', config: null, product: 'OpenWITSML Practice Store', file: 'OpenWITSML-Practice-Store' },
  sim: { entry: 'rig-sim.mjs', ui: 'sim', config: 'tauri.sim.conf.json', product: 'OpenWITSML Rig Simulator', file: 'OpenWITSML-Rig-Simulator' },
};
const todo = which === 'all' ? Object.keys(PROGRAMS) : [which];
for (const k of todo) if (!PROGRAMS[k]) throw new Error(`usage: node tools/bundle-lab.mjs [store|sim|all] [--stage-only]`);
if (!existsSync(join(root, 'packages', 'core', 'dist', 'index.js'))) throw new Error('packages are not built: run `pnpm build` first');

const major = Number(process.versions.node.split('.')[0]);
const bundle = (entry, outfile) =>
  build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: `node${major}`,
    // Some bundled CommonJS dependencies call require(); give the ESM bundle one.
    banner: { js: "import { createRequire as __owCreateRequire } from 'node:module'; const require = __owCreateRequire(import.meta.url);" },
    logLevel: 'warning',
  });
const size = (f) => `${(statSync(f).size / 1024).toFixed(0)} kB`;

async function stage(key) {
  const p = PROGRAMS[key];
  console.log(`\n==> Staging ${p.product}`);
  rmSync(out, { recursive: true, force: true });
  const app = join(out, 'app');
  mkdirSync(join(app, 'ui'), { recursive: true });

  await bundle(join(lab, 'src', p.entry), join(app, 'server.mjs'));
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: `openwitsml-lab-${key}`, private: true, type: 'module' }, null, 2) + '\n');
  console.log(`    server.mjs ${size(join(app, 'server.mjs'))}`);

  cpSync(join(lab, 'ui', p.ui, 'index.html'), join(app, 'ui', 'index.html'));
  for (const f of ['lab.css', 'lab.js', 'layout.js']) cpSync(join(lab, 'ui', f), join(app, 'ui', f));
  // The design tokens OpenWITSML itself uses, so the two programs look like it.
  cpSync(join(root, 'apps', 'desktop', 'src', 'tokens.css'), join(app, 'ui', 'tokens.css'));

  if (key === 'store') {
    mkdirSync(join(app, 'scripts'), { recursive: true });
    for (const f of readdirSync(join(lab, 'scripts'))) cpSync(join(lab, 'scripts', f), join(app, 'scripts', f));
    for (const f of ['setup-pds-store.ps1', 'add-pds-town-site.ps1', 'fix-mongodb-for-pds.ps1']) cpSync(join(root, 'tools', f), join(app, 'scripts', f));
    mkdirSync(join(app, 'seed'), { recursive: true });
    for (const f of readdirSync(join(root, 'examples', 'seed')).filter((f) => f.endsWith('.xml'))) cpSync(join(root, 'examples', 'seed', f), join(app, 'seed', f));
    console.log(`    ${readdirSync(join(app, 'scripts')).length} scripts, ${readdirSync(join(app, 'seed')).length} sample documents`);
  } else {
    for (const f of ['etp12-sim.mjs', 'wits-sim.mjs']) {
      await bundle(join(root, 'tools', f), join(app, f));
      console.log(`    ${f} ${size(join(app, f))}`);
    }
  }

  mkdirSync(join(out, 'node'), { recursive: true });
  cpSync(process.execPath, join(out, 'node', process.platform === 'win32' ? 'node.exe' : 'node'));
  console.log(`    Node ${process.version}`);
}

function installer(key) {
  const p = PROGRAMS[key];
  console.log(`==> Building the installer of ${p.product}`);
  const cargoBin = join(homedir(), '.cargo', 'bin');
  const env = { ...process.env, PATH: `${cargoBin}${delimiter}${process.env.PATH ?? process.env.Path ?? ''}` };
  const cli = ['exec', 'tauri', 'build', ...(p.config ? ['--config', join('src-tauri', p.config)] : [])];
  const r = spawnSync('pnpm', cli, { cwd: lab, env, stdio: 'inherit', shell: true });
  if (r.status !== 0) throw new Error(`tauri build failed for ${p.product}`);
  const built = join(tauriDir, 'target', 'release', 'bundle', 'nsis', `${p.product}_${version}_x64-setup.exe`);
  if (!existsSync(built)) throw new Error(`installer not found: ${built}`);
  const dest = join(root, 'release', `lab-${version}`);
  mkdirSync(dest, { recursive: true });
  const to = join(dest, `${p.file}_${version}_x64-setup.exe`);
  cpSync(built, to);
  console.log(`    ${to} (${(statSync(to).size / 1024 / 1024).toFixed(1)} MB)`);
}

for (const key of todo) {
  await stage(key);
  if (!stageOnly) installer(key);
}
console.log(stageOnly ? `\nStaged ${todo.at(-1)} in ${out}` : `\nInstallers are in ${join(root, 'release', `lab-${version}`)}`);
