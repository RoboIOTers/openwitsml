import { isIP } from 'node:net';

/**
 * Which browser origins may call the API. The daemon only answers CORS for its own screen and for
 * development servers on this machine; any other web page open in a browser on the rig PC gets no
 * CORS headers, so the browser refuses its requests (and refuses the preflight that any JSON write
 * needs). Non-browser clients (curl, scripts, the CLI) send no Origin and are unaffected.
 *
 * Allowed: the daemon's own origin (whatever host and port it was reached on), loopback origins on any
 * port (Vite dev servers), the Tauri shell's origins, and OPENWITSML_CORS_ORIGINS (comma separated).
 */
export function allowedOrigin(origin: string | undefined, host: string | undefined, extra: string[] = []): boolean {
  if (!origin) return false;
  if (host && (origin === `http://${host}` || origin === `https://${host}`)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)) return true;
  if (/^(tauri:\/\/localhost|https?:\/\/tauri\.localhost)$/i.test(origin)) return true;
  return extra.includes(origin);
}

/** True for 127.0.0.0/8, ::1 and their IPv4-mapped forms; also for an unknown address (in-process requests). */
export function isLoopback(address: string | undefined): boolean {
  if (!address) return true;
  const a = address.startsWith('::ffff:') ? address.slice(7) : address;
  if (a === '::1') return true;
  return isIP(a) === 4 && a.startsWith('127.');
}

export function extraOrigins(env = process.env.OPENWITSML_CORS_ORIGINS): string[] {
  return (env ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}
