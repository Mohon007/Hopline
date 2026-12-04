import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, idParam, notFound, parse } from '../http.js';
import type { AppDeps } from '../app.js';
import { hashPassword } from '../../crypto.js';
import {
  createTenantWithUser,
  EmailTakenError,
  getAdminOverview,
  listAdminSessions,
  listAdminUsers,
  updateAdminUser,
} from '../../repos/users.js';
import { requestLogout } from '../../repos/waSessions.js';
import { sql } from '../../db/pool.js';

type Deps = AppDeps & {
  requireAdmin: (req: FastifyRequest) => Promise<void>;
};

export async function registerAdminRoutes(app: FastifyInstance, d: Deps) {
  const { pool } = d;
  const adminOnly = { preHandler: d.requireAdmin };
  const nudge = (sessionId: string) => d.producer?.nudgeSession(sessionId).catch(() => false);

  app.get('/api/admin/overview', adminOnly, async () => getAdminOverview(pool));

  app.get('/api/admin/users', adminOnly, async () => ({
    data: await listAdminUsers(pool),
  }));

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
    await requestLogout(pool, row.tenant_id, id);
    await nudge(id);
    return { ok: true };
  });
}
