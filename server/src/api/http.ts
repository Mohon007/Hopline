import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import type { WaSessionRow } from '../repos/waSessions.js';
import type { MessageRow } from '../repos/messages.js';
import { formatPeer } from '../worker/events.js';

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export const notFound = (what = 'Resource') => new HttpError(404, 'not_found', `${what} not found`);

export function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) {
    const first = r.error.issues[0];
    const where = first?.path.length ? `${first.path.join('.')}: ` : '';
    throw new HttpError(400, 'invalid_request', `${where}${first?.message ?? 'invalid request'}`);
  }
  return r.data;
}

export const idParam = z.object({ id: z.string().uuid('must be a UUID') });

export function sendError(reply: FastifyReply, err: HttpError) {
  for (const [k, v] of Object.entries(err.headers)) reply.header(k, v);
  return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message } });
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

export function sessionDto(s: WaSessionRow, includeQr = false) {
  const qrValid = s.status === 'qr' && s.qrCode && s.qrExpiresAt && new Date(s.qrExpiresAt).getTime() > Date.now();
  return {
    id: s.id,
    name: s.name,
    status: s.status,
    phoneNumber: s.phoneNumber ? `+${s.phoneNumber}` : null,
    displayName: s.displayName,
    lastError: s.lastError,
    busy: !!s.pendingAction,
    connectedAt: iso(s.connectedAt),
    createdAt: iso(s.createdAt),
    updatedAt: iso(s.updatedAt),
    ...(includeQr ? { qr: qrValid ? s.qrCode : null, qrExpiresAt: qrValid ? iso(s.qrExpiresAt) : null } : {}),
  };
}

export function messageDto(m: MessageRow) {
  return {
    id: m.id,
    sessionId: m.sessionId,
    direction: m.direction,
    ...(m.direction === 'out' ? { to: formatPeer(m.peer) } : { from: formatPeer(m.peer) }),
    type: m.messageType,
    text: m.body,
    status: m.status,
    error: m.error,
    createdAt: iso(m.createdAt),
    updatedAt: iso(m.updatedAt),
    sentAt: iso(m.sentAt),
    deliveredAt: iso(m.deliveredAt),
    readAt: iso(m.readAt),
    failedAt: iso(m.failedAt),
  };
}
