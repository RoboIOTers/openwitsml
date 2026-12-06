import type { FastifyRequest } from 'fastify';
import { defaultActor, type AuditOrigin } from '@openwitsml/state';
import type { Requester } from './jobs.js';

const ORIGINS: AuditOrigin[] = ['ui', 'cli', 'api'];

/**
 * Who sent a request, for the audit trail. The desktop UI sends `x-openwitsml-origin: ui`; anything
 * else is `api`. The actor is the signed-in user; while sign-in is off (no users yet) it is the
 * account the daemon runs as, or an `x-openwitsml-actor` header a trusted local tool supplies.
 */
export function requester(req: FastifyRequest): Requester & { actor: string } {
  const o = String(req.headers['x-openwitsml-origin'] ?? '');
  const origin = ORIGINS.includes(o as AuditOrigin) ? (o as AuditOrigin) : 'api';
  if (req.user) return { origin, actor: req.user.username };
  const a = req.headers['x-openwitsml-actor'];
  return { origin, actor: typeof a === 'string' && a.trim() ? a.trim().slice(0, 120) : defaultActor() };
}
