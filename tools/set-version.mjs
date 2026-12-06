#!/usr/bin/env node
/**
 * One version everywhere: node tools/set-version.mjs 0.2.0
 *
 * Writes it to the root and every workspace package.json, the daemon's version.ts (what /health and
 * /metrics report), the core client's CLIENT_VERSION (the User-Agent stores see), the Tauri shell's
 * Cargo.toml and tauri.conf.json, and moves the CHANGELOG's Unreleased section under the new version.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const version = process.argv[2];
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? '')) {
  console.error('usage: node tools/set-version.mjs <x.y.z>');
  process.exit(2);
}

const edit = (file, fn) => {
  const before = readFileSync(file, 'utf8');
  const after = fn(before);
  if (after !== before) {
    writeFileSync(file, after);
    console.log(`  ${file.slice(root.length + 1)}`);
  }
};
const json = (file) => edit(file, (s) => s.replace(/("version":\s*)"[^"]*"/, `$1"${version}"`));

console.log(`==> ${version}`);
json(join(root, 'package.json'));
for (const dir of ['packages', 'apps']) {
  for (const name of readdirSync(join(root, dir))) {
    try {
      json(join(root, dir, name, 'package.json'));
    } catch {
      // not a package
    }
  }
}
edit(join(root, 'apps', 'daemon', 'src', 'version.ts'), (s) => s.replace(/DAEMON_VERSION = '[^']*'/, `DAEMON_VERSION = '${version}'`));
edit(join(root, 'packages', 'core', 'src', 'client.ts'), (s) => s.replace(/CLIENT_VERSION = '[^']*'/, `CLIENT_VERSION = '${version}'`));
edit(join(root, 'apps', 'shell', 'src-tauri', 'Cargo.toml'), (s) => s.replace(/^version = "[^"]*"/m, `version = "${version}"`));
json(join(root, 'apps', 'shell', 'src-tauri', 'tauri.conf.json'));
edit(join(root, 'apps', 'lab', 'src-tauri', 'Cargo.toml'), (s) => s.replace(/^version = "[^"]*"/m, `version = "${version}"`));
json(join(root, 'apps', 'lab', 'src-tauri', 'tauri.conf.json'));
edit(join(root, 'CHANGELOG.md'), (s) => {
  if (s.includes(`## [${version}]`)) return s;
  const today = new Date().toISOString().slice(0, 10);
  return s
    .replace('## [Unreleased]\n', `## [Unreleased]\n\n## [${version}] - ${today}\n`)
    .replace(/\[Unreleased\]: (.*)compare\/v[^.]+\.[^.]+\.[^.]+\.\.\.HEAD/, `[Unreleased]: $1compare/v${version}...HEAD\n[${version}]: $1releases/tag/v${version}`);
});
console.log('Now: git commit -am "Release ' + version + '" && git tag v' + version);
