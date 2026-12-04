import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, idParam, messageDto, notFound, parse, sessionDto } from '../http.js';
import type { AppDeps } from '../app.js';
import { SESSION_COOKIE } from '../app.js';
import type { RateLimiter } from '../rateLimit.js';
import { hashPassword, randomToken, verifyPassword } from '../../crypto.js';
import { createTenantWithUser, createUserSession, deleteUserSession, EmailTakenError, findUserByEmail } from '../../repos/users.js';
import {
  countSessions,
  createSession,
  getSessionForTenant,
  listSessions,
  requestConnect,
  requestLogout,
  softDeleteSession,
} from '../../repos/waSessions.js';
import { countActiveApiKeys, createApiKey, listApiKeys, revokeApiKey } from '../../repos/apiKeys.js';
import { createOutboundMessage, getMessageForTenant, listMessagesForTenant, markEnqueued, OUT_STATUSES } from '../../repos/messages.js';
import { normalizePhone, PhoneError } from '../../phone.js';
import {
  countWebhooks,
  createDeliveries,
  createWebhook,
  deleteWebhook,
  getWebhookForTenant,
  listDeliveries,
  listWebhooks,
  markDeliveriesEnqueued,
  rotateWebhookSecret,
  updateWebhook,
  WEBHOOK_EVENTS,
} from '../../repos/webhooks.js';
import { PermanentWebhookError } from '../../webhooks/safeHttp.js';

type Deps = AppDeps & {
  requireUser: (req: FastifyRequest) => Promise<void>;
  loginLimiter: RateLimiter;
  apiLimiter: RateLimiter;
  checkWebhookUrl: (url: string) => Promise<void>;
};

const NOT_SENDABLE = new Set(['new', 'logged_out', 'failed', 'stopped', 'qr_timeout']);

// A dummy hash so unknown emails take as long as wrong passwords.
let dummyHash: Promise<string> | null = null;

export async function registerDashboardRoutes(app: FastifyInstance, d: Deps) {
  const { config, pool } = d;
  const authed = { preHandler: d.requireUser };
  const tenant = (req: FastifyRequest) => req.user!.tenantId;

  const nudge = (sessionId: string) => d.producer?.nudgeSession(sessionId).catch(() => false);

  const setSessionCookie = async (reply: import('fastify').FastifyReply, userId: string, rememberMe = true) => {
    const token = randomToken(32);
    const ttlHours = rememberMe ? config.rememberSessionTtlHours : config.sessionTtlHours;
    await createUserSession(pool, userId, token, ttlHours);
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: config.cookieSecure,
      sameSite: 'lax',
      path: '/',
      ...(rememberMe ? { maxAge: ttlHours * 3600 } : {}),
    });
  };

  // ---------------- auth ----------------
  const credentials = z.object({
    email: z.string().trim().toLowerCase().email().max(320),
    password: z.string().min(8, 'must be at least 8 characters').max(200),
  });

  app.post('/api/auth/signup', async (req, reply) => {
    if (!config.signupEnabled) throw new HttpError(403, 'signup_disabled', 'Sign-up is disabled');
    const rl = await d.loginLimiter.hit(`signup:${req.ip}`);
    if (!rl.allowed) throw new HttpError(429, 'rate_limited', 'Too many attempts, try again shortly', { 'retry-after': String(rl.resetSeconds) });
    const body = parse(credentials.extend({ company: z.string().trim().min(1).max(200).optional() }), req.body);
    let ids;
    try {
      ids = await createTenantWithUser(pool, {
        email: body.email,
        passwordHash: await hashPassword(body.password),
        company: body.company ?? body.email.split('@')[1],
      });
    } catch (err) {
      if (err instanceof EmailTakenError) throw new HttpError(409, 'email_taken', 'An account with this email already exists');
      throw err;
    }
    await setSessionCookie(reply, ids.userId);
    return reply.status(201).send({ ok: true });
  });

  app.post('/api/auth/login', async (req, reply) => {
    const rl = await d.loginLimiter.hit(`login:${req.ip}`);
    if (!rl.allowed) throw new HttpError(429, 'rate_limited', 'Too many attempts, try again shortly', { 'retry-after': String(rl.resetSeconds) });
    const body = parse(
      z.object({
        email: z.string().trim().toLowerCase().max(320),
        password: z.string().max(200),
        rememberMe: z.boolean().optional().default(true),
      }),
      req.body,
    );
    const user = await findUserByEmail(pool, body.email);
    dummyHash ??= hashPassword('dummy-password-for-timing');
    const ok = user ? await verifyPassword(body.password, user.passwordHash) : (await verifyPassword(body.password, await dummyHash), false);
    if (!user || !ok) throw new HttpError(401, 'invalid_credentials', 'Email or password is incorrect');
    if (user.disabledAt) throw new HttpError(403, 'account_disabled', 'This account has been disabled');
    await setSessionCookie(reply, user.id, body.rememberMe);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await deleteUserSession(pool, token);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', authed, async (req) => ({
    id: req.user!.id,
    email: req.user!.email,
    tenantId: req.user!.tenantId,
    tenantName: req.user!.tenantName,
    role: req.user!.role,
  }));

  // ---------------- WhatsApp sessions ----------------
  app.get('/api/wa-sessions', authed, async (req) => ({ data: (await listSessions(pool, tenant(req))).map((s) => sessionDto(s)) }));

  app.post('/api/wa-sessions', authed, async (req, reply) => {
    const body = parse(z.object({ name: z.string().trim().min(1).max(100) }), req.body);
    if ((await countSessions(pool, tenant(req))) >= config.limits.sessionsPerTenant) {
      throw new HttpError(409, 'limit_reached', `You can connect up to ${config.limits.sessionsPerTenant} numbers`);
    }
    const s = await createSession(pool, tenant(req), body.name);
    return reply.status(201).send(sessionDto(s, true));
  });

  app.get('/api/wa-sessions/:id', authed, async (req) => {
    const { id } = parse(idParam, req.params);
    const s = await getSessionForTenant(pool, tenant(req), id);
    if (!s) throw notFound('Session');
    return sessionDto(s, true);
  });

  app.post('/api/wa-sessions/:id/connect', authed, async (req) => {
    const { id } = parse(idParam, req.params);
    const s = await getSessionForTenant(pool, tenant(req), id);
    if (!s) throw notFound('Session');
    if (!(await requestConnect(pool, tenant(req), id))) {
      throw new HttpError(409, 'busy', 'A disconnect is still in progress, try again in a few seconds');
    }
    const queued = await nudge(id);
    return { ...sessionDto((await getSessionForTenant(pool, tenant(req), id))!, true), workerNotified: !!queued };
  });

  app.post('/api/wa-sessions/:id/disconnect', authed, async (req) => {
    const { id } = parse(idParam, req.params);
    if (!(await requestLogout(pool, tenant(req), id))) throw notFound('Session');
    await nudge(id);
    return sessionDto((await getSessionForTenant(pool, tenant(req), id))!, true);
  });

  app.delete('/api/wa-sessions/:id', authed, async (req, reply) => {
    const { id } = parse(idParam, req.params);
    if (!(await softDeleteSession(pool, tenant(req), id))) throw notFound('Session');
    await nudge(id);
    return reply.status(204).send();
  });

  app.post('/api/wa-sessions/:id/test-message', authed, async (req, reply) => {
    const { id } = parse(idParam, req.params);
    const tenantId = tenant(req);

    const rl = await d.apiLimiter.hit(`send:${tenantId}`);
    reply.header('x-ratelimit-limit', String(rl.limit)).header('x-ratelimit-remaining', String(rl.remaining));
    if (!rl.allowed) {
      throw new HttpError(429, 'rate_limited', `Rate limit of ${rl.limit} requests per minute exceeded`, {
        'retry-after': String(rl.resetSeconds),
      });
    }

    const body = parse(
      z.object({
        to: z.string().min(1).max(32),
        text: z.string().min(1, 'must not be empty').max(4096, 'must be at most 4096 characters'),
      }),
      req.body,
    );

    let phone;
    try {
      phone = normalizePhone(body.to);
    } catch (err) {
      if (err instanceof PhoneError) throw new HttpError(400, 'invalid_number', err.message);
      throw err;
    }

    const s = await getSessionForTenant(pool, tenantId, id);
    if (!s) throw notFound('Session');
    if (s.desiredState !== 'running' || !s.phoneNumber || NOT_SENDABLE.has(s.status)) {
      throw new HttpError(409, 'session_not_connected', 'This WhatsApp number is not connected. Scan the QR code first.');
    }

    const { message } = await createOutboundMessage(pool, {
      tenantId,
      sessionId: id,
      to: phone.digits,
      text: body.text,
      apiKeyId: null,
      idempotencyKey: null,
    });
    if (d.producer) {
      const queued = await d.producer.enqueueSends([message.id]);
      if (queued.length) await markEnqueued(pool, queued).catch(() => undefined);
    }
    return reply.status(202).send(messageDto(message));
  });

  // ---------------- API keys ----------------
  app.get('/api/api-keys', authed, async (req) => ({ data: await listApiKeys(pool, tenant(req)) }));

  app.post('/api/api-keys', authed, async (req, reply) => {
    const body = parse(z.object({ name: z.string().trim().min(1).max(100) }), req.body);
    if ((await countActiveApiKeys(pool, tenant(req))) >= config.limits.apiKeysPerTenant) {
      throw new HttpError(409, 'limit_reached', `You can have up to ${config.limits.apiKeysPerTenant} active keys`);
    }
    const k = await createApiKey(pool, tenant(req), body.name);
    reply.header('cache-control', 'no-store');
    return reply.status(201).send({ id: k.id, name: body.name, prefix: k.prefix, key: k.key });
  });

  app.post('/api/api-keys/:id/revoke', authed, async (req) => {
    const { id } = parse(idParam, req.params);
    if (!(await revokeApiKey(pool, tenant(req), id))) throw notFound('API key');
    return { ok: true };
  });

  // ---------------- messages ----------------
  app.get('/api/messages', authed, async (req) => {
    const q = parse(
      z.object({
        status: z.enum([...OUT_STATUSES, 'received']).optional(),
        direction: z.enum(['in', 'out']).optional(),
        sessionId: z.string().uuid().optional(),
        before: z.string().datetime({ offset: true }).optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      }),
      req.query,
    );
    const rows = await listMessagesForTenant(pool, tenant(req), { ...q, before: q.before ? new Date(q.before) : undefined });
    return { data: rows.map(messageDto), nextBefore: rows.length === q.limit ? rows[rows.length - 1].createdAt.toISOString() : null };
  });

  app.get('/api/messages/:id', authed, async (req) => {
    const { id } = parse(idParam, req.params);
    const m = await getMessageForTenant(pool, tenant(req), id);
    if (!m) throw notFound('Message');
    return messageDto(m);
  });

  // ---------------- webhooks ----------------
  const events = z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length);
  const urlField = z.string().trim().url().max(2000);

  const checkUrl = async (url: string) => {
    try {
      await d.checkWebhookUrl(url);
    } catch (err) {
      const msg = err instanceof PermanentWebhookError ? err.message : 'Could not resolve the webhook host';
      throw new HttpError(400, 'invalid_webhook_url', msg);
    }
  };

  app.get('/api/webhooks', authed, async (req) => ({ data: await listWebhooks(pool, tenant(req)), events: WEBHOOK_EVENTS }));

  app.post('/api/webhooks', authed, async (req, reply) => {
    const body = parse(z.object({ url: urlField, events: events.default([...WEBHOOK_EVENTS]) }), req.body);
    await checkUrl(body.url);
    if ((await countWebhooks(pool, tenant(req))) >= config.limits.webhooksPerTenant) {
      throw new HttpError(409, 'limit_reached', `You can register up to ${config.limits.webhooksPerTenant} webhooks`);
    }
    const { webhook, secret } = await createWebhook(pool, d.enc, tenant(req), body.url, [...new Set(body.events)]);
    reply.header('cache-control', 'no-store');
    return reply.status(201).send({ ...webhook, secret });
  });

  app.patch('/api/webhooks/:id', authed, async (req) => {
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({ url: urlField.optional(), events: events.optional(), enabled: z.boolean().optional() }), req.body);
    if (body.url) await checkUrl(body.url);
    if (!(await updateWebhook(pool, tenant(req), id, { ...body, events: body.events ? [...new Set(body.events)] : undefined }))) {
      throw notFound('Webhook');
    }
    return getWebhookForTenant(pool, tenant(req), id);
  });

  app.post('/api/webhooks/:id/rotate-secret', authed, async (req, reply) => {
    const { id } = parse(idParam, req.params);
    const secret = await rotateWebhookSecret(pool, d.enc, tenant(req), id);
    if (!secret) throw notFound('Webhook');
    reply.header('cache-control', 'no-store');
    return { secret };
  });

  app.delete('/api/webhooks/:id', authed, async (req, reply) => {
    const { id } = parse(idParam, req.params);
    if (!(await deleteWebhook(pool, tenant(req), id))) throw notFound('Webhook');
    return reply.status(204).send();
  });

  app.post('/api/webhooks/:id/test', authed, async (req) => {
    const { id } = parse(idParam, req.params);
    const hook = await getWebhookForTenant(pool, tenant(req), id);
    if (!hook) throw notFound('Webhook');
    if (!hook.enabled) throw new HttpError(409, 'disabled', 'Enable the webhook first');
    const ids = await createDeliveries(pool, tenant(req), 'webhook.test', { message: 'This is a test event.' }, id);
    const queued = d.producer ? await d.producer.enqueueWebhooks(ids) : [];
    await markDeliveriesEnqueued(pool, queued);
    return { eventId: ids[0] ?? null };
  });

  app.get('/api/webhooks/:id/deliveries', authed, async (req) => {
    const { id } = parse(idParam, req.params);
    const hook = await getWebhookForTenant(pool, tenant(req), id);
    if (!hook) throw notFound('Webhook');
    const rows = await listDeliveries(pool, tenant(req), id, 50);
    return {
      data: rows.map((r) => ({
        id: r.id,
        eventType: r.eventType,
        status: r.status,
        attempts: r.attempts,
        lastStatusCode: r.lastStatusCode,
        lastError: r.lastError,
        createdAt: r.createdAt,
        deliveredAt: r.deliveredAt,
      })),
    };
  });
}
