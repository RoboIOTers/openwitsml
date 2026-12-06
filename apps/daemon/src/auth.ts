import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { StateDb } from '@openwitsml/state';
import { isLoopback } from './origins.js';

/**
 * Logins and roles for the daemon's API (the screen and any script that talks to it).
 *
 * While no user exists the daemon stays open, as before, so an upgrade never locks anyone out; the
 * screen offers to create the first admin. From then on every request needs a session token
 * (`Authorization: Bearer …`) and each route needs a minimum role:
 *
 * - viewer   — read everything: stores, logs, jobs, dashboard, audit
 * - operator — viewer + start/stop sync jobs, WITS0 feeds and outputs, send test alerts
 * - editor   — operator + write to stores (edit, delete, copy), create and change jobs, feeds, outputs, the dictionary
 * - admin    — editor + store connections, alert settings (reading them too), users
 *
 * Passwords are scrypt-hashed; sessions live in memory (a daemon restart signs everyone out) and
 * expire after 12 h without use. The CLI talks to stores directly and is outside these roles.
 * While open, the daemon serves only loopback callers (origins.ts).
 */

export type Role = 'viewer' | 'operator' | 'editor' | 'admin';
export const ROLES: Role[] = ['viewer', 'operator', 'editor', 'admin'];

export interface User {
  id: string;
  username: string;
  displayName?: string;
  role: Role;
  disabled?: boolean;
  createdAt: string;
  /** scrypt$<salt b64>$<hash b64> */
  passwordHash: string;
}

export type PublicUser = Omit<User, 'passwordHash'>;

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const SESSION_IDLE_MS = 12 * 3600_000;
const MIN_PASSWORD = 8;
/** Five wrong passwords for one user name from one address pause that pair for 30 s. */
const NAME_LOCK_AFTER = 5;
const NAME_LOCK_MS = 30_000;
/** An address that fails this often in the window is refused outright, whatever names it tries. */
const ADDRESS_LIMIT = 30;
const ADDRESS_WINDOW_MS = 15 * 60_000;
const FAILURES_MAX = 10_000;

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(pw, salt, 32);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [kind, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const got = await scryptAsync(pw, Buffer.from(salt, 'base64'), expected.length);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const at = (role: Role) => ROLES.indexOf(role);

/** Minimum role for a request; 'public' needs no session. */
export function requiredRole(method: string, path: string): Role | 'public' {
  if (method === 'OPTIONS') return 'public';
  if (/^\/(health|auth\/(status|login|setup))$/.test(path)) return 'public';
  // The screen itself (the sign-in page has to load before anyone is signed in).
  if (method === 'GET' && (path === '/' || path.startsWith('/assets/'))) return 'public';
  if (path.startsWith('/auth/')) return 'viewer';
  if (path.startsWith('/users')) return 'admin';
  // Alert settings hold webhook URLs and SMTP details: admin only, reading included.
  if (path === '/alerts/settings') return 'admin';
  if (method === 'GET') return 'viewer';
  if (method === 'POST' && /^\/connections\/[^/]+\/(test|query|etp\/test)$/.test(path)) return 'viewer';
  // A mapping dry run reads both stores and writes nothing; so do the two read-only QA/QC operations.
  if (method === 'POST' && (path === '/sync/preview' || path === '/qaqc/analyse' || path === '/qaqc/compare')) return 'viewer';
  if (method === 'POST' && /^\/(jobs|wits\/feeds|wits\/outputs)\/[^/]+\/(start|stop|run-once)$/.test(path)) return 'operator';
  if (method === 'POST' && (path === '/alerts/test' || /^\/alerts\/[^/]+\/ack$/.test(path))) return 'operator';
  if (/^\/connections(\/[^/]+)?$/.test(path)) return 'admin';
  return 'editor';
}

interface Session {
  userId: string;
  lastUsed: number;
}

export class AuthService {
  private readonly sessions = new Map<string, Session>();
  private readonly failures = new Map<string, { count: number; until: number }>();

  constructor(private readonly state: StateDb) {}

  users(): User[] {
    return this.state.records<User>('user');
  }

  /** Sign-in is required once any user exists. */
  enabled(): boolean {
    return this.users().length > 0;
  }

  publicUser(u: User): PublicUser {
    const { passwordHash: _h, ...rest } = u;
    return rest;
  }

  async createUser(input: { username: string; password: string; role: Role; displayName?: string }): Promise<User> {
    const username = String(input.username ?? '').trim();
    if (!/^[A-Za-z0-9._@-]{2,64}$/.test(username)) throw badRequest('username: 2–64 letters, digits or . _ @ -');
    if (!ROLES.includes(input.role)) throw badRequest(`role must be one of ${ROLES.join(', ')}`);
    if (this.users().some((u) => u.username.toLowerCase() === username.toLowerCase())) throw badRequest(`user ${username} already exists`);
    checkPassword(input.password);
    const user: User = { id: randomUUID(), username, displayName: input.displayName?.trim() || undefined, role: input.role, createdAt: new Date().toISOString(), passwordHash: await hashPassword(input.password) };
    this.state.putRecord('user', user.id, user);
    return user;
  }

  async updateUser(id: string, patch: { role?: Role; displayName?: string; disabled?: boolean; password?: string }): Promise<User> {
    const u = this.users().find((x) => x.id === id);
    if (!u) throw Object.assign(new Error(`No user ${id}`), { statusCode: 404 });
    const next: User = { ...u };
    if (patch.role !== undefined) {
      if (!ROLES.includes(patch.role)) throw badRequest(`role must be one of ${ROLES.join(', ')}`);
      next.role = patch.role;
    }
    if (patch.displayName !== undefined) next.displayName = patch.displayName.trim() || undefined;
    if (patch.disabled !== undefined) next.disabled = patch.disabled;
    if (patch.password !== undefined) {
      checkPassword(patch.password);
      next.passwordHash = await hashPassword(patch.password);
    }
    this.guardLastAdmin(u, next);
    this.state.putRecord('user', id, next);
    if (next.disabled || patch.password !== undefined) this.endSessionsOf(id);
    return next;
  }

  deleteUser(id: string): User {
    const u = this.users().find((x) => x.id === id);
    if (!u) throw Object.assign(new Error(`No user ${id}`), { statusCode: 404 });
    this.guardLastAdmin(u, undefined);
    this.state.deleteRecord('user', id);
    this.endSessionsOf(id);
    return u;
  }

  /**
   * Throttling is keyed by caller address as well as user name, so a stranger guessing at the admin's
   * name from elsewhere slows only themselves down, not the admin. (On the rig PC itself every caller
   * is 127.0.0.1, where the screen's own CORS rules keep other web pages out.)
   */
  async login(username: string, password: string, address = 'local'): Promise<{ token: string; user: User }> {
    const now = Date.now();
    this.pruneFailures(now);
    const key = String(username ?? '').toLowerCase();
    const addr = this.failures.get(`addr|${address}`);
    if (addr && addr.count >= ADDRESS_LIMIT) throw Object.assign(new Error(`Too many failed sign-ins from ${address}; try again in ${Math.ceil((addr.until - now) / 1000)} s`), { statusCode: 429 });
    const pair = this.failures.get(`${address}|${key}`);
    if (pair && pair.until > now) throw Object.assign(new Error(`Too many failed sign-ins for ${username}; try again in ${Math.ceil((pair.until - now) / 1000)} s`), { statusCode: 429 });
    const u = this.users().find((x) => x.username.toLowerCase() === key);
    const ok = u && !u.disabled && (await verifyPassword(String(password ?? ''), u.passwordHash));
    if (!ok || !u) {
      const count = (pair?.count ?? 0) + 1;
      this.failures.set(`${address}|${key}`, { count, until: count >= NAME_LOCK_AFTER ? now + NAME_LOCK_MS : now + ADDRESS_WINDOW_MS });
      this.failures.set(`addr|${address}`, { count: (addr?.count ?? 0) + 1, until: now + ADDRESS_WINDOW_MS });
      throw Object.assign(new Error('Wrong user name or password'), { statusCode: 401 });
    }
    this.failures.delete(`${address}|${key}`);
    return { token: this.openSession(u.id), user: u };
  }

  /** Forgets expired throttle entries, and the oldest ones if a flood has filled the map. */
  private pruneFailures(now: number): void {
    for (const [k, f] of this.failures) if (f.until <= now) this.failures.delete(k);
    if (this.failures.size > FAILURES_MAX) for (const k of [...this.failures.keys()].slice(0, this.failures.size - FAILURES_MAX)) this.failures.delete(k);
  }

  openSession(userId: string): string {
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(token, { userId, lastUsed: Date.now() });
    return token;
  }

  logout(token: string): void {
    this.sessions.delete(token);
  }

  /** The user behind a token, sliding its expiry; undefined for a missing, expired or disabled one. */
  userFor(token: string | undefined): User | undefined {
    if (!token) return undefined;
    const s = this.sessions.get(token);
    if (!s) return undefined;
    if (Date.now() - s.lastUsed > SESSION_IDLE_MS) {
      this.sessions.delete(token);
      return undefined;
    }
    const u = this.users().find((x) => x.id === s.userId);
    if (!u || u.disabled) {
      this.sessions.delete(token);
      return undefined;
    }
    s.lastUsed = Date.now();
    return u;
  }

  private endSessionsOf(userId: string): void {
    for (const [t, s] of this.sessions) if (s.userId === userId) this.sessions.delete(t);
  }

  private guardLastAdmin(before: User, after: User | undefined): void {
    const wasAdmin = before.role === 'admin' && !before.disabled;
    const staysAdmin = after && after.role === 'admin' && !after.disabled;
    if (!wasAdmin || staysAdmin) return;
    const others = this.users().filter((u) => u.id !== before.id && u.role === 'admin' && !u.disabled);
    if (!others.length) throw badRequest('keep at least one active admin');
  }
}

function checkPassword(pw: unknown): void {
  if (typeof pw !== 'string' || pw.length < MIN_PASSWORD) throw badRequest(`password must be at least ${MIN_PASSWORD} characters`);
}

function badRequest(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  return typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: User;
  }
}

/** The permission gate and the /auth and /users routes. */
export async function registerAuth(app: FastifyInstance, auth: AuthService, state: StateDb): Promise<void> {
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const path = req.url.split('?')[0];
    const need = requiredRole(req.method, path);
    const user = auth.userFor(bearer(req));
    if (user) req.user = user;
    if (need === 'public') return;
    if (!auth.enabled()) {
      // Open mode is for this computer only: on a network address, nothing but setup works until
      // the first admin exists (OPENWITSML_HOST widened before sign-in was set up).
      if (!isLoopback(req.socket?.localAddress)) return reply.status(403).send({ error: { kind: 'auth', message: 'Sign-in is not set up yet: this daemon answers other computers only after the first admin exists (POST /auth/setup from the daemon PC, or the Users tab there)' } });
      return;
    }
    if (!user) return reply.status(401).send({ error: { kind: 'auth', message: 'Sign in first' } });
    if (at(user.role) < at(need)) {
      // A refused change is worth knowing about: record who tried what.
      state.audit({ actor: user.username, origin: req.headers['x-openwitsml-origin'] === 'ui' ? 'ui' : 'api', action: 'auth.denied', ok: false, message: `${req.method} ${path} needs ${need}; ${user.username} is ${user.role}` });
      return reply.status(403).send({ error: { kind: 'auth', message: `This needs the ${need} role; ${user.username} is ${user.role}` } });
    }
  });

  const audit = (req: FastifyRequest, action: string, ok: boolean, message?: string) =>
    state.audit({ actor: req.user?.username ?? 'anonymous', origin: req.headers['x-openwitsml-origin'] === 'ui' ? 'ui' : 'api', action, ok, message });

  app.get('/auth/status', async (req) => ({ authRequired: auth.enabled(), user: req.user ? auth.publicUser(req.user) : null, roles: ROLES }));

  /** First admin, only while no user exists. */
  app.post<{ Body: { username: string; password: string; displayName?: string } }>('/auth/setup', async (req, reply) => {
    if (auth.enabled()) return reply.status(409).send({ error: { kind: 'auth', message: 'Users already exist; sign in instead' } });
    const user = await auth.createUser({ ...req.body, role: 'admin' });
    req.user = user;
    audit(req, 'user.create', true, `first admin ${user.username}; sign-in now required`);
    return { token: auth.openSession(user.id), user: auth.publicUser(user) };
  });

  app.post<{ Body: { username: string; password: string } }>('/auth/login', async (req) => {
    try {
      const { token, user } = await auth.login(req.body?.username, req.body?.password, req.ip);
      req.user = user;
      audit(req, 'auth.login', true);
      return { token, user: auth.publicUser(user) };
    } catch (e) {
      state.audit({ actor: String(req.body?.username ?? '?').slice(0, 64), origin: 'api', action: 'auth.login', ok: false, message: (e as Error).message });
      throw e;
    }
  });

  app.post('/auth/logout', async (req, reply) => {
    const t = bearer(req);
    if (t) auth.logout(t);
    return reply.status(204).send();
  });

  app.get('/auth/me', async (req) => (req.user ? auth.publicUser(req.user) : null));

  app.post<{ Body: { current: string; next: string } }>('/auth/password', async (req, reply) => {
    if (!req.user) return reply.status(401).send({ error: { kind: 'auth', message: 'Sign in first' } });
    if (!(await verifyPassword(String(req.body?.current ?? ''), req.user.passwordHash))) return reply.status(400).send({ error: { kind: 'auth', message: 'Current password is wrong' } });
    await auth.updateUser(req.user.id, { password: req.body?.next });
    audit(req, 'user.password', true, req.user.username);
    return { token: auth.openSession(req.user.id) };
  });

  app.get('/users', async () => auth.users().map((u) => auth.publicUser(u)));

  app.post<{ Body: { username: string; password: string; role: Role; displayName?: string } }>('/users', async (req, reply) => {
    const u = await auth.createUser(req.body);
    audit(req, 'user.create', true, `${u.username} (${u.role})`);
    return reply.status(201).send(auth.publicUser(u));
  });

  app.put<{ Params: { id: string }; Body: { role?: Role; displayName?: string; disabled?: boolean; password?: string } }>('/users/:id', async (req) => {
    const u = await auth.updateUser(req.params.id, req.body ?? {});
    const what = Object.keys(req.body ?? {}).map((k) => (k === 'password' ? 'password reset' : k)).join(', ');
    audit(req, 'user.update', true, `${u.username}: ${what}`);
    return auth.publicUser(u);
  });

  app.delete<{ Params: { id: string } }>('/users/:id', async (req, reply) => {
    const u = auth.deleteUser(req.params.id);
    audit(req, 'user.delete', true, u.username);
    return reply.status(204).send();
  });
}
