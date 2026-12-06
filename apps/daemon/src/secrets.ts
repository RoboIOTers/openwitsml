import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Secrets at rest (connection and inline-store passwords).
 *
 * One random AES-256 data key per data directory, kept in `secret.key`. On Windows the key is wrapped
 * with DPAPI (CurrentUser by default; LocalMachine when OPENWITSML_SECRET_SCOPE=machine, which the
 * service installer sets so a LocalSystem service and an admin shell can share C:\ProgramData).
 * Elsewhere it is a 0600 file. Each secret is AES-256-GCM sealed as `enc:v1:<base64 iv|tag|ct>`, so
 * copying connections.json to another machine or account yields nothing usable.
 */

export type KeyProtection = 'dpapi-user' | 'dpapi-machine' | 'file';

export interface SecretBox {
  readonly protection: KeyProtection;
  seal(plain: string): string;
  /** Throws when the value was sealed with a different key. */
  open(sealed: string): string;
}

const PREFIX = 'enc:v1:';

export function isSealed(value: string | undefined): value is string {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

interface KeyFile {
  v: 1;
  protection: KeyProtection;
  key: string;
}

export interface SecretBoxOptions {
  /** Override for tests and non-Windows hosts; default: dpapi-* on win32, file elsewhere. */
  protection?: KeyProtection;
}

export function openSecretBox(keyFile: string, opts: SecretBoxOptions = {}): SecretBox {
  let protection: KeyProtection;
  let key: Buffer;
  if (existsSync(keyFile)) {
    const kf = JSON.parse(readFileSync(keyFile, 'utf8')) as KeyFile;
    protection = kf.protection;
    try {
      key = unwrap(Buffer.from(kf.key, 'base64'), protection);
    } catch (e) {
      throw new Error(
        `Cannot unlock ${keyFile} (${protection}): ${(e as Error).message}. ` +
          (protection === 'dpapi-user'
            ? 'It was created by another Windows account; run the daemon as that account, or delete the file and re-enter the passwords.'
            : 'Delete the file and re-enter the passwords.'),
      );
    }
    if (key.length !== 32) throw new Error(`${keyFile} does not hold a 256-bit key`);
  } else {
    protection = opts.protection ?? defaultProtection();
    key = randomBytes(32);
    const kf: KeyFile = { v: 1, protection, key: wrap(key, protection).toString('base64') };
    mkdirSync(dirname(keyFile), { recursive: true });
    const tmp = `${keyFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(kf, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, keyFile);
    if (process.platform !== 'win32') chmodSync(keyFile, 0o600);
  }

  return {
    protection,
    seal(plain) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
      return PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
    },
    open(sealed) {
      if (!isSealed(sealed)) return sealed;
      const buf = Buffer.from(sealed.slice(PREFIX.length), 'base64');
      const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
    },
  };
}

function defaultProtection(): KeyProtection {
  if (process.platform !== 'win32') return 'file';
  return process.env.OPENWITSML_SECRET_SCOPE === 'machine' ? 'dpapi-machine' : 'dpapi-user';
}

function wrap(key: Buffer, p: KeyProtection): Buffer {
  return p === 'file' ? key : dpapi('Protect', key, p === 'dpapi-machine' ? 'LocalMachine' : 'CurrentUser');
}

function unwrap(blob: Buffer, p: KeyProtection): Buffer {
  return p === 'file' ? blob : dpapi('Unprotect', blob, p === 'dpapi-machine' ? 'LocalMachine' : 'CurrentUser');
}

/** Node has no DPAPI binding; Windows PowerShell 5.1 does, and this runs once per daemon start. */
function dpapi(op: 'Protect' | 'Unprotect', data: Buffer, scope: 'CurrentUser' | 'LocalMachine'): Buffer {
  if (process.platform !== 'win32') throw new Error('DPAPI is only available on Windows');
  const script =
    'Add-Type -AssemblyName System.Security; ' +
    '$d = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
    '$e = [Text.Encoding]::UTF8.GetBytes("openwitsml.secret.v1"); ' +
    `$r = [Security.Cryptography.ProtectedData]::${op}($d, $e, [Security.Cryptography.DataProtectionScope]::${scope}); ` +
    '[Console]::Out.Write([Convert]::ToBase64String($r))';
  // The absolute path: a powershell.exe earlier on PATH must not get our key material.
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const out = execFileSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    input: data.toString('base64'),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return Buffer.from(out.trim(), 'base64');
}
