import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, idParam, messageDto, notFound, parse, sessionDto } from '../http.js';
import type { AppDeps } from '../app.js';
import type { RateLimiter } from '../rateLimit.js';
import { normalizePhone, PhoneError } from '../../phone.js';
import { getSessionForTenant, listSessions } from '../../repos/waSessions.js';
import {
  createOutboundMessage,
  findIdempotentReplay,
  getMessageForTenant,
  IdempotencyConflictError,
  markEnqueued,
} from '../../repos/messages.js';

type Deps = AppDeps & {
  requireApiKey: (req: FastifyRequest) => Promise<void>;
  apiLimiter: RateLimiter;
};

const NOT_SENDABLE = new Set(['new', 'logged_out', 'failed', 'stopped', 'qr_timeout']);

const sendBody = z.object({
  sessionId: z.string().uuid('must be a session UUID'),
  to: z.string().min(1).max(32),
  text: z.string().min(1, 'must not be empty').max(4096, 'must be at most 4096 characters'),
});

export async function registerV1Routes(app: FastifyInstance, d: Deps) {
  const { pool } = d;
  const keyed = { preHandler: d.requireApiKey };

  app.post('/v1/messages', keyed, async (req, reply) => {
    const { tenantId, id: apiKeyId } = req.apiKey!;

    const rl = await d.apiLimiter.hit(`send:${tenantId}`);
    reply.header('x-ratelimit-limit', String(rl.limit)).header('x-ratelimit-remaining', String(rl.remaining));
    if (!rl.allowed) {
      throw new HttpError(429, 'rate_limited', `Rate limit of ${rl.limit} requests per minute exceeded`, {
        'retry-after': String(rl.resetSeconds),
      });
    }

    const body = parse(sendBody, req.body);
    const rawKey = req.headers['idempotency-key'];
    const idemKey = typeof rawKey === 'string' ? rawKey.trim() : null;
    if (idemKey !== null && !/^[\x21-\x7e]{1,255}$/.test(idemKey)) {
      throw new HttpError(400, 'invalid_request', 'Idempotency-Key must be 1-255 visible ASCII characters');
    }

    let phone;
    try {
      phone = normalizePhone(body.to);
    } catch (err) {
      if (err instanceof PhoneError) throw new HttpError(400, 'invalid_number', err.message);
      throw err;
    }
    const payload = { sessionId: body.sessionId, to: phone.digits, text: body.text };

    try {
      if (idemKey) {
        const replay = await findIdempotentReplay(pool, tenantId, idemKey, payload);
        if (replay) return reply.status(202).header('idempotent-replayed', 'true').send(messageDto(replay));
      }

      // Ownership: the session must belong to the key's customer. Other tenants' sessions look like 404.
      const session = await getSessionForTenant(pool, tenantId, body.sessionId);
      if (!session) throw notFound('Session');
      if (session.desiredState !== 'running' || !session.phoneNumber || NOT_SENDABLE.has(session.status)) {
        throw new HttpError(409, 'session_not_connected', 'This WhatsApp number is not connected. Scan the QR code in the dashboard.');
      }

      const { message, replayed } = await createOutboundMessage(pool, { tenantId, ...payload, apiKeyId, idempotencyKey: idemKey });
      if (replayed) return reply.status(202).header('idempotent-replayed', 'true').send(messageDto(message));

      // The message is durable in SQL now. Hand it to Redis; if that fails the worker's relay picks it up.
      if (d.producer) {
        const queued = await d.producer.enqueueSends([message.id]);
        if (queued.length) await markEnqueued(pool, queued).catch(() => undefined);
      }
      return reply.status(202).header('location', `/v1/messages/${message.id}`).send(messageDto(message));
    } catch (err) {
      if (err instanceof IdempotencyConflictError) throw new HttpError(409, 'idempotency_key_reused', err.message);
      throw err;
    }
  });

  app.get('/v1/messages/:id', keyed, async (req) => {
    const { id } = parse(idParam, req.params);
    const m = await getMessageForTenant(pool, req.apiKey!.tenantId, id);
    if (!m) throw notFound('Message');
    return messageDto(m);
  });

  app.get('/v1/sessions', keyed, async (req) => ({
    data: (await listSessions(pool, req.apiKey!.tenantId)).map((s) => sessionDto(s)),
  }));
}
