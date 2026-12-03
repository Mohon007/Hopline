import { randomUUID } from 'node:crypto';
import { sql, withTransaction, isUniqueViolation, lowerId, type Exec, type Pool } from '../db/pool.js';
import { sha256Hex } from '../crypto.js';

export const OUT_STATUSES = ['queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'unknown'] as const;
export type OutStatus = (typeof OUT_STATUSES)[number];
export type MessageStatus = OutStatus | 'received';

export type MessageRow = {
  id: string;
  tenantId: string;
  sessionId: string;
  direction: 'out' | 'in';
  peer: string;
  body: string | null;
  messageType: string;
  status: MessageStatus;
  waMessageId: string | null;
  error: string | null;
  attempts: number;
  createdAt: Date;
  updatedAt: Date;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
};

const COLS = `id, tenant_id, session_id, direction, peer, body, message_type, status, wa_message_id, error, attempts,
  created_at, updated_at, sent_at, delivered_at, read_at, failed_at`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function map(r: any): MessageRow {
  return {
    id: lowerId(r.id)!,
    tenantId: lowerId(r.tenant_id)!,
    sessionId: lowerId(r.session_id)!,
    direction: r.direction,
    peer: r.peer,
    body: r.body,
    messageType: r.message_type,
    status: r.status,
    waMessageId: r.wa_message_id,
    error: r.error,
    attempts: r.attempts,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    sentAt: r.sent_at,
    deliveredAt: r.delivered_at,
    readAt: r.read_at,
    failedAt: r.failed_at,
  };
}

export function requestHash(p: { sessionId: string; to: string; text: string }) {
  return sha256Hex(JSON.stringify([p.sessionId.toLowerCase(), p.to, p.text]));
}

export class IdempotencyConflictError extends Error {}

/**
 * Durably records an outbound message. With an idempotency key, a repeat of the same request
 * returns the original message; a different payload under the same key is a conflict.
 */
export async function createOutboundMessage(
  pool: Pool,
  input: { tenantId: string; sessionId: string; to: string; text: string; apiKeyId: string | null; idempotencyKey: string | null },
): Promise<{ message: MessageRow; replayed: boolean }> {
  const hash = requestHash(input);
  if (input.idempotencyKey) {
    const existing = await findByIdempotencyKey(pool, input.tenantId, input.idempotencyKey);
    if (existing) return resolveReplay(existing, hash);
  }
  const id = randomUUID();
  try {
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, id)
      .input('tenant', sql.UniqueIdentifier, input.tenantId)
      .input('session', sql.UniqueIdentifier, input.sessionId)
      .input('peer', sql.VarChar(100), input.to)
      .input('body', sql.NVarChar(sql.MAX), input.text)
      .input('idem', sql.NVarChar(255), input.idempotencyKey)
      .input('hash', sql.Char(64), hash)
      .input('key', sql.UniqueIdentifier, input.apiKeyId)
      .query(`
INSERT INTO dbo.messages (id, tenant_id, session_id, direction, peer, body, status, idempotency_key, request_hash, api_key_id)
VALUES (@id, @tenant, @session, 'out', @peer, @body, 'queued', @idem, @hash, @key)`);
  } catch (err) {
    if (input.idempotencyKey && isUniqueViolation(err)) {
      // Lost a race with a concurrent identical request.
      const existing = await findByIdempotencyKey(pool, input.tenantId, input.idempotencyKey);
      if (existing) return resolveReplay(existing, hash);
    }
    throw err;
  }
  return { message: (await getMessageById(pool, id))!, replayed: false };
}

/**
 * Checks an Idempotency-Key before any other validation, so a client retrying after a
 * network error always gets its original message back. Returns null if the key is new.
 */
export async function findIdempotentReplay(
  pool: Pool,
  tenantId: string,
  key: string,
  payload: { sessionId: string; to: string; text: string },
) {
  const existing = await findByIdempotencyKey(pool, tenantId, key);
  return existing ? resolveReplay(existing, requestHash(payload)).message : null;
}

function resolveReplay(existing: { row: MessageRow; hash: string | null }, hash: string) {
  if (existing.hash !== hash) {
    throw new IdempotencyConflictError('Idempotency-Key was already used with a different request body');
  }
  return { message: existing.row, replayed: true };
}

async function findByIdempotencyKey(pool: Pool, tenantId: string, key: string) {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .input('idem', sql.NVarChar(255), key)
    .query(`SELECT ${COLS}, request_hash FROM dbo.messages WHERE tenant_id = @tenant AND idempotency_key = @idem`);
  const row = r.recordset[0];
  return row ? { row: map(row), hash: row.request_hash as string | null } : null;
}

export async function getMessageById(exec: Exec, id: string) {
  const r = await exec.request().input('id', sql.UniqueIdentifier, id).query(`SELECT ${COLS} FROM dbo.messages WHERE id = @id`);
  return r.recordset[0] ? map(r.recordset[0]) : null;
}

export async function getMessageForTenant(pool: Pool, tenantId: string, id: string) {
  const r = await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .query(`SELECT ${COLS} FROM dbo.messages WHERE id = @id AND tenant_id = @tenant`);
  return r.recordset[0] ? map(r.recordset[0]) : null;
}

export async function listMessagesForTenant(
  pool: Pool,
  tenantId: string,
  f: { status?: string; direction?: string; sessionId?: string; before?: Date; limit: number },
) {
  const where = ['tenant_id = @tenant'];
  const req = pool.request().input('tenant', sql.UniqueIdentifier, tenantId).input('limit', sql.Int, f.limit);
  if (f.status) {
    where.push('status = @status');
    req.input('status', sql.VarChar(12), f.status);
  }
  if (f.direction) {
    where.push('direction = @direction');
    req.input('direction', sql.VarChar(3), f.direction);
  }
  if (f.sessionId) {
    where.push('session_id = @session');
    req.input('session', sql.UniqueIdentifier, f.sessionId);
  }
  if (f.before) {
    where.push('created_at < @before');
    req.input('before', sql.DateTime2(3), f.before);
  }
  const r = await req.query(`SELECT TOP (@limit) ${COLS} FROM dbo.messages WHERE ${where.join(' AND ')} ORDER BY created_at DESC`);
  return r.recordset.map(map);
}

export async function markEnqueued(pool: Pool, ids: string[]) {
  if (!ids.length) return;
  await pool
    .request()
    .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(ids))
    .query(`UPDATE dbo.messages SET enqueued_at = SYSUTCDATETIME()
            WHERE id IN (SELECT CAST(value AS UNIQUEIDENTIFIER) FROM OPENJSON(@ids)) AND status = 'queued'`);
}

/** Outbox relay: queued messages that never reached Redis (or whose job was lost). */
export async function listMessagesToEnqueue(pool: Pool, limit = 200) {
  const r = await pool.request().input('limit', sql.Int, limit).query<{ id: string }>(`
SELECT TOP (@limit) id FROM dbo.messages
WHERE status = 'queued'
  AND ((enqueued_at IS NULL AND created_at < DATEADD(SECOND, -5, SYSUTCDATETIME()))
       OR enqueued_at < DATEADD(MINUTE, -30, SYSUTCDATETIME()))
ORDER BY created_at`);
  return r.recordset.map((x) => lowerId(x.id)!);
}

// ---------------- send state machine (worker) ----------------

/**
 * queued -> sending. Records the WhatsApp message id *before* the send, so an interrupted
 * send can later be matched to delivery receipts instead of being sent twice.
 */
export async function claimForSending(pool: Pool, id: string, waMessageId: string) {
  const r = await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .input('wa', sql.VarChar(100), waMessageId)
    .query(`
UPDATE dbo.messages
SET status = 'sending', wa_message_id = @wa, sending_at = SYSUTCDATETIME(), attempts = attempts + 1, updated_at = SYSUTCDATETIME()
WHERE id = @id AND status = 'queued'`);
  return r.rowsAffected[0] === 1;
}

export async function markSent(pool: Pool, id: string) {
  const r = await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .query(`UPDATE dbo.messages SET status = 'sent', sent_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME()
            WHERE id = @id AND status = 'sending'`);
  return r.rowsAffected[0] === 1;
}

/** Terminal failure. Only from states where nothing is known to have reached WhatsApp. */
export async function markFailed(pool: Pool, id: string, error: string, from: OutStatus[] = ['queued', 'sending']) {
  const r = await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .input('err', sql.NVarChar(500), error.slice(0, 500))
    .input('from', sql.NVarChar(200), JSON.stringify(from))
    .query(`UPDATE dbo.messages SET status = 'failed', error = @err, failed_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME()
            WHERE id = @id AND status IN (SELECT value FROM OPENJSON(@from))`);
  return r.rowsAffected[0] === 1;
}

export async function markUnknown(pool: Pool, id: string, reason: string) {
  const r = await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .input('err', sql.NVarChar(500), reason.slice(0, 500))
    .query(`UPDATE dbo.messages SET status = 'unknown', error = @err, updated_at = SYSUTCDATETIME()
            WHERE id = @id AND status = 'sending'`);
  return r.rowsAffected[0] === 1;
}

/**
 * After a crash or restart, a message still in 'sending' may or may not have reached WhatsApp.
 * It is marked 'unknown' and NOT resent; a later delivery receipt can still upgrade it.
 */
export async function recoverInterruptedSends(pool: Pool, olderThanSeconds = 0) {
  const r = await pool
    .request()
    .input('age', sql.Int, olderThanSeconds)
    .query<{ id: string; tenant_id: string; session_id: string; peer: string }>(`
UPDATE dbo.messages
SET status = 'unknown', updated_at = SYSUTCDATETIME(),
    error = N'Send was interrupted (worker restart or disconnect). It may or may not have been delivered; it was not resent automatically.'
OUTPUT inserted.id, inserted.tenant_id, inserted.session_id, inserted.peer
WHERE status = 'sending' AND sending_at <= DATEADD(SECOND, -@age, SYSUTCDATETIME())`);
  return r.recordset.map((x) => ({ id: lowerId(x.id)!, tenantId: lowerId(x.tenant_id)!, sessionId: lowerId(x.session_id)!, peer: x.peer }));
}

const RECEIPT_TRANSITIONS: Record<'sent' | 'delivered' | 'read', { from: OutStatus[]; col: string }> = {
  sent: { from: ['sending', 'unknown'], col: 'sent_at' },
  delivered: { from: ['sending', 'sent', 'unknown'], col: 'delivered_at' },
  read: { from: ['sending', 'sent', 'delivered', 'unknown'], col: 'read_at' },
};

/** Applies a WhatsApp receipt. Status only moves forward. Returns the updated row, or null. */
export async function applyReceipt(pool: Pool, sessionId: string, waMessageId: string, status: 'sent' | 'delivered' | 'read') {
  const t = RECEIPT_TRANSITIONS[status];
  const r = await pool
    .request()
    .input('session', sql.UniqueIdentifier, sessionId)
    .input('wa', sql.VarChar(100), waMessageId)
    .input('status', sql.VarChar(12), status)
    .input('from', sql.NVarChar(200), JSON.stringify(t.from))
    .query(`
UPDATE dbo.messages
SET status = @status, ${t.col} = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME(),
    error = CASE WHEN status = 'unknown' THEN NULL ELSE error END
OUTPUT inserted.id
WHERE session_id = @session AND direction = 'out' AND wa_message_id = @wa AND status IN (SELECT value FROM OPENJSON(@from))`);
  const id = r.recordset[0]?.id;
  return id ? getMessageById(pool, lowerId(id)!) : null;
}

export async function markFailedByWaId(pool: Pool, sessionId: string, waMessageId: string, error: string) {
  const r = await pool
    .request()
    .input('session', sql.UniqueIdentifier, sessionId)
    .input('wa', sql.VarChar(100), waMessageId)
    .input('err', sql.NVarChar(500), error.slice(0, 500))
    .query(`
UPDATE dbo.messages SET status = 'failed', error = @err, failed_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME()
OUTPUT inserted.id
WHERE session_id = @session AND direction = 'out' AND wa_message_id = @wa AND status IN ('sending', 'sent', 'unknown')`);
  const id = r.recordset[0]?.id;
  return id ? getMessageById(pool, lowerId(id)!) : null;
}

/** Text of an outbound message, used by Baileys to re-encrypt when the recipient asks for a retry. */
export async function getOutboundTextByWaId(pool: Pool, sessionId: string, waMessageId: string) {
  const r = await pool
    .request()
    .input('session', sql.UniqueIdentifier, sessionId)
    .input('wa', sql.VarChar(100), waMessageId)
    .query<{ body: string | null }>(
      `SELECT body FROM dbo.messages WHERE session_id = @session AND direction = 'out' AND wa_message_id = @wa`,
    );
  return r.recordset[0]?.body ?? null;
}

/** Stores an inbound message. Returns null when it was already stored (duplicate delivery). */
export async function insertInboundMessage(
  pool: Pool,
  input: { tenantId: string; sessionId: string; from: string; text: string | null; messageType: string; waMessageId: string },
) {
  const id = randomUUID();
  try {
    await withTransaction(pool, async (tx) => {
      await tx
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('tenant', sql.UniqueIdentifier, input.tenantId)
        .input('session', sql.UniqueIdentifier, input.sessionId)
        .input('peer', sql.VarChar(100), input.from)
        .input('body', sql.NVarChar(sql.MAX), input.text)
        .input('type', sql.VarChar(40), input.messageType.slice(0, 40))
        .input('wa', sql.VarChar(100), input.waMessageId)
        .query(`
INSERT INTO dbo.messages (id, tenant_id, session_id, direction, peer, body, message_type, status, wa_message_id)
VALUES (@id, @tenant, @session, 'in', @peer, @body, @type, 'received', @wa)`);
    });
  } catch (err) {
    if (isUniqueViolation(err)) return null;
    throw err;
  }
  return getMessageById(pool, id);
}
