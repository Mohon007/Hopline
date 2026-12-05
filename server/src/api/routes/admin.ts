import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, idParam, messageDto, notFound, parse, sessionDto } from '../http.js';
import type { AppDeps } from '../app.js';
import { hashPassword } from '../../crypto.js';
import {
  createTenantWithUser,
  EmailTakenError,
  getAdminOverview,
  getAdminUserById,
  listAdminSessions,
  listAdminUsers,
  updateAdminUser,
} from '../../repos/users.js';
import { getSessionForTenant, listSessions, requestLogout } from '../../repos/waSessions.js';
import { listApiKeys } from '../../repos/apiKeys.js';
import { createOutboundMessage, getMessageForTenant, listMessagesForTenant, markEnqueued } from '../../repos/messages.js';
import { listWebhooks } from '../../repos/webhooks.js';
import { normalizePhone, PhoneError } from '../../phone.js';
import { lowerId, sql } from '../../db/pool.js';

type Deps = AppDeps & {
  requireAdmin: (req: FastifyRequest) => Promise<void>;
};

const NOT_SENDABLE = new Set(['new', 'logged_out', 'failed', 'stopped', 'qr_timeout']);

export async function registerAdminRoutes(app: FastifyInstance, d: Deps) {
  const { pool } = d;
  const adminOnly = { preHandler: d.requireAdmin };
  const nudge = (sessionId: string) => d.producer?.nudgeSession(sessionId).catch(() => false);

  app.get('/api/admin/overview', adminOnly, async () => getAdminOverview(pool));

  app.get('/api/admin/users', adminOnly, async () => ({
    data: await listAdminUsers(pool),
  }));

  app.get('/api/admin/users/:id/workspace', adminOnly, async (req) => {
    const { id } = parse(idParam, req.params);
    const user = await getAdminUserById(pool, id);
    if (!user) throw notFound('User');
    const [sessions, messages, apiKeys, webhooks] = await Promise.all([
      listSessions(pool, user.tenantId),
      listMessagesForTenant(pool, user.tenantId, { limit: 50 }),
      listApiKeys(pool, user.tenantId),
      listWebhooks(pool, user.tenantId),
    ]);
    return {
      user,
      sessions: sessions.map((s) => sessionDto(s)),
      messages: messages.map(messageDto),
      apiKeys,
      webhooks,
    };
  });

  app.post('/api/admin/users', adminOnly, async (req, reply) => {
    const body = parse(
      z.object({
        email: z.string().trim().toLowerCase().email().max(320),
        password: z.string().min(8, 'must be at least 8 characters').max(200),
        company: z.string().trim().min(1).max(200).optional(),
        role: z.enum(['user', 'admin']).default('user'),
      }),
      req.body,
    );
    try {
      const ids = await createTenantWithUser(pool, {
        email: body.email,
        passwordHash: await hashPassword(body.password),
        company: body.company ?? body.email.split('@')[1],
        role: body.role,
      });
      return reply.status(201).send(ids);
    } catch (err) {
      if (err instanceof EmailTakenError) throw new HttpError(409, 'email_taken', 'An account with this email already exists');
      throw err;
    }
  });

  app.patch('/api/admin/users/:id', adminOnly, async (req) => {
    const { id } = parse(idParam, req.params);
    const body = parse(
      z
        .object({
          role: z.enum(['user', 'admin']).optional(),
          disabled: z.boolean().optional(),
        })
        .refine((v) => v.role !== undefined || v.disabled !== undefined, { message: 'Provide role or disabled' }),
      req.body,
    );
    if (id === req.user!.id && (body.role === 'user' || body.disabled === true)) {
      throw new HttpError(400, 'cannot_modify_self', 'You cannot demote or disable your own account');
    }
    if (!(await updateAdminUser(pool, id, body))) throw notFound('User');
    return { ok: true };
  });

  app.get('/api/admin/sessions', adminOnly, async () => ({
    data: await listAdminSessions(pool),
  }));

  app.post('/api/admin/sessions/:id/disconnect', adminOnly, async (req) => {
    const { id } = parse(idParam, req.params);
    const r = await pool
      .request()
      .input('id', sql.UniqueIdentifier, id)
      .query<{ tenant_id: string }>('SELECT tenant_id FROM dbo.wa_sessions WHERE id = @id AND deleted_at IS NULL');
    const row = r.recordset[0];
    if (!row) throw notFound('Session');
    await requestLogout(pool, lowerId(row.tenant_id)!, id);
    await nudge(id);
    return { ok: true };
  });

  app.post('/api/admin/sessions/:id/test-message', adminOnly, async (req, reply) => {
    const { id } = parse(idParam, req.params);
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

    const r = await pool
      .request()
      .input('id', sql.UniqueIdentifier, id)
      .query<{ tenant_id: string }>('SELECT tenant_id FROM dbo.wa_sessions WHERE id = @id AND deleted_at IS NULL');
    const row = r.recordset[0];
    if (!row) throw notFound('Session');

    const tenantId = lowerId(row.tenant_id)!;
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

  app.get('/api/admin/messages/:id', adminOnly, async (req) => {
    const { id } = parse(idParam, req.params);
    const r = await pool
      .request()
      .input('id', sql.UniqueIdentifier, id)
      .query<{ tenant_id: string }>('SELECT tenant_id FROM dbo.messages WHERE id = @id');
    const row = r.recordset[0];
    if (!row) throw notFound('Message');
    const m = await getMessageForTenant(pool, lowerId(row.tenant_id)!, id);
    if (!m) throw notFound('Message');
    return messageDto(m);
  });
}
