#!/usr/bin/env node
/**
 * Creates the first admin on a daemon that has no users yet, from the machine the daemon runs on:
 *   node tools/first-admin.mjs <username> <password> [http://127.0.0.1:7391]
 * Until an admin exists the daemon answers other machines with 403, so on a Linux host or in Docker
 * this is how sign-in gets set up (docker exec openwitsml node tools/first-admin.mjs admin '…').
 */
const [username, password, base = `http://127.0.0.1:${process.env.OPENWITSML_PORT ?? 7391}`] = process.argv.slice(2);
if (!username || !password) {
  console.error('usage: node tools/first-admin.mjs <username> <password> [daemon url]');
  process.exit(2);
}
const res = await fetch(`${base}/auth/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
const body = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`${res.status}: ${body?.error?.message ?? 'failed'}`);
  process.exit(1);
}
console.log(`admin "${body.user.username}" created; sign-in is now required on ${base}`);
