import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import type { Config } from '../config.js';
import type { Pool } from '../db/pool.js';
import type { Encryptor } from '../crypto.js';
import type { Producer } from '../queue.js';
import { HttpError, sendError } from './http.js';
import { RateLimiter } from './rateLimit.js';
import { getUserBySessionToken, type AuthUser } from '../repos/users.js';
import { findActiveApiKey, touchApiKey } from '../repos/apiKeys.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerV1Routes } from './routes/v1.js';
import { resolveAllowed, validateWebhookUrl } from '../webhooks/safeHttp.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
    apiKey?: { id: string; tenantId: string };
  }
}

export type AppDeps = {
  config: Config;
  pool: Pool;
  enc: Encryptor;
  logger: Logger;
  /** null when Redis is not configured/reachable at startup; enqueueing then falls back to the outbox relay. */
  producer: Producer | null;
  redis: Redis | null;
  /** Override for tests. Default: https only + every resolved address must be public. */
  checkWebhookUrl?: (url: string) => Promise<void>;
  staticDir?: string | null;
};

export const SESSION_COOKIE = 'hl_session';
export const CSRF_HEADER = 'x-hopline-csrf';

const DEFAULT_STATIC = fileURLToPath(new URL('../../public/', import.meta.url));

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config } = deps;
  const app = Fastify({
    loggerInstance: deps.logger as unknown as FastifyBaseLogger,
    // Fastify also accepts a hop count (number) at runtime; its types omit it.
    trustProxy: config.trustProxy as boolean | string,
    bodyLimit: 64 * 1024,
  });

  await app.register(cookie);

  const apiLimiter = new RateLimiter(deps.redis, config.queuePrefix, config.limits.apiPerMinute);
  const loginLimiter = new RateLimiter(deps.redis, config.queuePrefix, config.limits.loginPerMinute);

  const checkWebhookUrl =
    deps.checkWebhookUrl ??
    (async (url: string) => {
      const u = validateWebhookUrl(url);
      await resolveAllowed(u.hostname.replace(/^\[|\]$/g, ''));
    });

  // ---- security headers ----
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
    reply.header('x-frame-options', 'DENY');
    reply.header(
      'content-security-policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    return payload;
  });

  // ---- CSRF: state-changing dashboard calls must carry a custom header (blocked cross-site by CORS) ----
  app.addHook('onRequest', async (req) => {
    if (req.url.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers[CSRF_HEADER] !== '1') {
      throw new HttpError(403, 'csrf', 'Missing CSRF header');
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) return sendError(reply, err);
    const e = err as { statusCode?: number; code?: string; message: string };
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      const code = e.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ? 'payload_too_large' : 'invalid_request';
      return sendError(reply, new HttpError(e.statusCode, code, e.statusCode === 413 ? 'Request body too large' : 'Invalid request'));
    }
    req.log.error({ errMessage: e.message, url: req.routeOptions?.url }, 'unhandled error');
    return sendError(reply, new HttpError(500, 'internal_error', 'Internal server error'));
  });

  // ---- auth helpers ----
  const requireUser = async (req: FastifyRequest) => {
    const token = req.cookies[SESSION_COOKIE];
    const user = token ? await getUserBySessionToken(deps.pool, token) : null;
    if (!user) throw new HttpError(401, 'unauthorized', 'Please sign in');
    req.user = user;
  };

  const requireAdmin = async (req: FastifyRequest) => {
    await requireUser(req);
    if (req.user!.role !== 'admin') throw new HttpError(403, 'forbidden', 'Admin access required');
  };

  const lastTouch = new Map<string, number>();
  const requireApiKey = async (req: FastifyRequest) => {
    const h = req.headers.authorization ?? '';
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    const key = m ? await findActiveApiKey(deps.pool, m[1]) : null;
    if (!key) {
      throw new HttpError(401, 'unauthorized', 'Missing, invalid or revoked API key', { 'www-authenticate': 'Bearer' });
    }
    req.apiKey = key;
    const now = Date.now();
    if ((lastTouch.get(key.id) ?? 0) < now - 60_000) {
      lastTouch.set(key.id, now);
      touchApiKey(deps.pool, key.id).catch(() => undefined);
    }
  };

  // ---- health ----
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async (_req, reply) => {
    let sqlOk = false;
    try {
      await deps.pool.request().query('SELECT 1 AS ok');
      sqlOk = true;
    } catch {
      sqlOk = false;
    }
    const redisOk = deps.redis?.status === 'ready';
    return reply.status(sqlOk ? 200 : 503).send({ ok: sqlOk, sql: sqlOk, redis: redisOk ? 'up' : 'down' });
  });

  app.get('/api/public-config', async () => ({ appName: config.appName, signupEnabled: config.signupEnabled, publicUrl: config.publicUrl ?? null }));

  await registerDashboardRoutes(app, { ...deps, requireUser, loginLimiter, apiLimiter, checkWebhookUrl });
  await registerAdminRoutes(app, { ...deps, requireAdmin });
  await registerV1Routes(app, { ...deps, requireApiKey, apiLimiter });

  // ---- dashboard SPA ----
  const staticDir = deps.staticDir === undefined ? DEFAULT_STATIC : deps.staticDir;
  const hasStatic = !!staticDir && existsSync(staticDir) && existsSync(`${staticDir}/index.html`);
  if (hasStatic) {
    await app.register(fastifyStatic, { root: staticDir!, wildcard: false, index: false, maxAge: '1h' });
  }
  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0];
    if (hasStatic && req.method === 'GET' && !path.startsWith('/api/') && !path.startsWith('/v1/')) {
      return reply.header('cache-control', 'no-store, no-cache, must-revalidate').sendFile('index.html', { cacheControl: false });
    }
    return sendError(reply, new HttpError(404, 'not_found', 'Route not found'));
  });

  return app;
}
