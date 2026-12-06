#!/usr/bin/env node
/**
 * Stages everything the desktop installer ships next to the Tauri shell, in
 * apps/shell/src-tauri/resources/:
 *
 *   node/node.exe            the Node runtime this build ran on (the daemon needs node:sqlite, Node 22.5+)
 *   daemon/daemon.mjs        the daemon and every workspace package, bundled into one file by esbuild
 *   daemon/node_modules/...  serialport and its dependencies, copied as-is (it loads a native .node addon)
 *   ui/                      the built desktop screen (apps/desktop/dist)
 *
 * Run `pnpm build` first. Usage: node tools/bundle-daemon.mjs
 */
import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'apps', 'shell', 'src-tauri', 'resources');
const daemonDir = join(root, 'apps', 'daemon');
const uiDist = join(root, 'apps', 'desktop', 'dist');

/** Packages that cannot be bundled (native addons) and are copied with their dependencies instead. */
const EXTERNAL = ['serialport'];

if (!existsSync(join(uiDist, 'index.html'))) throw new Error('apps/desktop/dist is missing: run `pnpm build` first');
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 5)) throw new Error(`Node ${process.version} has no node:sqlite; build with Node 22.5 or newer`);

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'daemon'), { recursive: true });

console.log('==> Bundling the daemon');
const result = await build({
  entryPoints: [join(daemonDir, 'src', 'index.ts')],
  outfile: join(out, 'daemon', 'daemon.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: `node${major}`,
  external: EXTERNAL,
  // Some bundled CommonJS dependencies call require(); give the ESM bundle one.
  banner: { js: "import { createRequire as __owCreateRequire } from 'node:module'; const require = __owCreateRequire(import.meta.url);" },
  logLevel: 'warning',
  metafile: true,
});
const bytes = statSync(join(out, 'daemon', 'daemon.mjs')).size;
console.log(`    daemon.mjs ${(bytes / 1024 / 1024).toFixed(1)} MB from ${Object.keys(result.metafile.inputs).length} modules`);
writeFileSync(join(out, 'daemon', 'package.json'), JSON.stringify({ name: 'openwitsml-daemon-bundle', private: true, type: 'module' }, null, 2) + '\n');

console.log('==> Copying native packages');
const copied = new Set();
/** Copies a package and, recursively, its production dependencies into daemon/node_modules. */
function copyPackage(name, fromDir) {
  if (copied.has(name)) return;
  const req = createRequire(join(fromDir, 'noop.js'));
  let pkgJson;
  try {
    pkgJson = req.resolve(`${name}/package.json`);
  } catch {
    // Packages whose "exports" hide package.json: walk up from the entry point instead.
    let dir = dirname(req.resolve(name));
    while (!existsSync(join(dir, 'package.json')) || JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name !== name) dir = dirname(dir);
    pkgJson = join(dir, 'package.json');
  }
  const src = realpathSync(dirname(pkgJson));
  copied.add(name);
  cpSync(src, join(out, 'daemon', 'node_modules', name), { recursive: true, dereference: true, filter: (p) => !/[\\/](test|tests|docs|\.github)$/.test(p) });
  const pkg = JSON.parse(readFileSync(pkgJson, 'utf8'));
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
    try {
      copyPackage(dep, src);
    } catch (e) {
      if (!(pkg.optionalDependencies ?? {})[dep]) throw e;
    }
  }
}
for (const name of EXTERNAL) copyPackage(name, daemonDir);
console.log(`    ${copied.size} packages: ${[...copied].join(', ')}`);

console.log('==> Copying the screen');
cpSync(uiDist, join(out, 'ui'), { recursive: true });

console.log('==> Copying the Node runtime');
mkdirSync(join(out, 'node'), { recursive: true });
const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
cpSync(process.execPath, join(out, 'node', nodeName));
console.log(`    ${process.execPath} (Node ${process.version})`);

console.log(`\nStaged in ${out}`);
