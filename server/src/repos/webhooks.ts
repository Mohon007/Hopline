import { randomUUID } from 'node:crypto';
import { sql, lowerId, type Pool } from '../db/pool.js';
import { generateWebhookSecret, type Encryptor } from '../crypto.js';

export const WEBHOOK_EVENTS = ['message.received', 'message.status'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number] | 'webhook.test';

export type WebhookRow = {
  id: string;
  tenantId: string;
  url: string;
  events: string[];
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const map = (r: any): WebhookRow => ({
  id: lowerId(r.id)!,
  tenantId: lowerId(r.tenant_id)!,
  url: r.url,
  events: String(r.events).split(',').filter(Boolean),
  enabled: !!r.enabled,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const secretAad = (webhookId: string) => `webhook-secret/${webhookId}`;

export async function listWebhooks(pool: Pool, tenantId: string) {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .query('SELECT id, tenant_id, url, events, enabled, created_at, updated_at FROM dbo.webhooks WHERE tenant_id = @tenant ORDER BY created_at');
  return r.recordset.map(map);
}

export async function getWebhookForTenant(pool: Pool, tenantId: string, id: string) {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .input('id', sql.UniqueIdentifier, id)
    .query('SELECT id, tenant_id, url, events, enabled, created_at, updated_at FROM dbo.webhooks WHERE id = @id AND tenant_id = @tenant');
  return r.recordset[0] ? map(r.recordset[0]) : null;
}

export async function countWebhooks(pool: Pool, tenantId: string) {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .query<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.webhooks WHERE tenant_id = @tenant');
  return r.recordset[0].n;
}

export async function createWebhook(pool: Pool, enc: Encryptor, tenantId: string, url: string, events: string[]) {
  const id = randomUUID();
  const secret = generateWebhookSecret();
  await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .input('url', sql.NVarChar(2000), url)
    .input('secret', sql.VarBinary(512), enc.encryptString(secret, secretAad(id)))
    .input('events', sql.VarChar(200), events.join(','))
    .query('INSERT INTO dbo.webhooks (id, tenant_id, url, secret_enc, events) VALUES (@id, @tenant, @url, @secret, @events)');
  return { webhook: (await getWebhookForTenant(pool, tenantId, id))!, secret };
}

export async function updateWebhook(pool: Pool, tenantId: string, id: string, patch: { url?: string; events?: string[]; enabled?: boolean }) {
  const sets = ['updated_at = SYSUTCDATETIME()'];
  const req = pool.request().input('tenant', sql.UniqueIdentifier, tenantId).input('id', sql.UniqueIdentifier, id);
  if (patch.url !== undefined) {
    sets.push('url = @url');
    req.input('url', sql.NVarChar(2000), patch.url);
  }
  if (patch.events !== undefined) {
    sets.push('events = @events');
    req.input('events', sql.VarChar(200), patch.events.join(','));
  }
  if (patch.enabled !== undefined) {
    sets.push('enabled = @enabled');
    req.input('enabled', sql.Bit, patch.enabled);
  }
  const r = await req.query(`UPDATE dbo.webhooks SET ${sets.join(', ')} WHERE id = @id AND tenant_id = @tenant`);
  return r.rowsAffected[0] === 1;
}

export async function rotateWebhookSecret(pool: Pool, enc: Encryptor, tenantId: string, id: string) {
  const secret = generateWebhookSecret();
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .input('id', sql.UniqueIdentifier, id)
    .input('secret', sql.VarBinary(512), enc.encryptString(secret, secretAad(id)))
    .query('UPDATE dbo.webhooks SET secret_enc = @secret, updated_at = SYSUTCDATETIME() WHERE id = @id AND tenant_id = @tenant');
  return r.rowsAffected[0] === 1 ? secret : null;
}

export async function deleteWebhook(pool: Pool, tenantId: string, id: string) {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .input('id', sql.UniqueIdentifier, id)
    .query('DELETE FROM dbo.webhooks WHERE id = @id AND tenant_id = @tenant');
  return r.rowsAffected[0] === 1;
}

/** For the worker: URL + decrypted secret of an enabled webhook. */
export async function getWebhookTarget(pool: Pool, enc: Encryptor, id: string) {
  const r = await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .query<{ url: string; secret_enc: Buffer; enabled: boolean }>('SELECT url, secret_enc, enabled FROM dbo.webhooks WHERE id = @id');
  const row = r.recordset[0];
  if (!row) return null;
  return { url: row.url, enabled: !!row.enabled, secret: enc.decryptString(Buffer.from(row.secret_enc), secretAad(id)) };
}

// ---------------- deliveries ----------------

export type DeliveryRow = {
  id: string;
  webhookId: string;
  tenantId: string;
  eventType: string;
  payload: string;
  status: 'pending' | 'succeeded' | 'failed';
  attempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: Date;
  deliveredAt: Date | null;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mapDelivery = (r: any): DeliveryRow => ({
  id: lowerId(r.id)!,
  webhookId: lowerId(r.webhook_id)!,
  tenantId: lowerId(r.tenant_id)!,
  eventType: r.event_type,
  payload: r.payload,
  status: r.status,
  attempts: r.attempts,
  lastStatusCode: r.last_status_code,
  lastError: r.last_error,
  createdAt: r.created_at,
  deliveredAt: r.delivered_at,
});

const DCOLS = 'id, webhook_id, tenant_id, event_type, payload, status, attempts, last_status_code, last_error, created_at, delivered_at';

/**
 * Creates one delivery per enabled, subscribed endpoint of the tenant (or only `onlyWebhookId`).
 * The delivery id doubles as the event id the receiver sees.
 */
export async function createDeliveries(
  pool: Pool,
  tenantId: string,
  eventType: WebhookEvent,
  data: Record<string, unknown>,
  onlyWebhookId?: string,
) {
  const req = pool.request().input('tenant', sql.UniqueIdentifier, tenantId);
  let where = 'tenant_id = @tenant AND enabled = 1';
  if (onlyWebhookId) {
    where += ' AND id = @only';
    req.input('only', sql.UniqueIdentifier, onlyWebhookId);
  }
  const hooks = await req.query<{ id: string; events: string }>(`SELECT id, events FROM dbo.webhooks WHERE ${where}`);
  const created: string[] = [];
  for (const h of hooks.recordset) {
    if (eventType !== 'webhook.test' && !h.events.split(',').includes(eventType)) continue;
    const id = randomUUID();
    const payload = JSON.stringify({ id, type: eventType, createdAt: new Date().toISOString(), data });
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, id)
      .input('hook', sql.UniqueIdentifier, h.id)
      .input('tenant', sql.UniqueIdentifier, tenantId)
      .input('type', sql.VarChar(50), eventType)
      .input('payload', sql.NVarChar(sql.MAX), payload)
      .query(`INSERT INTO dbo.webhook_deliveries (id, webhook_id, tenant_id, event_type, payload)
              VALUES (@id, @hook, @tenant, @type, @payload)`);
    created.push(id);
  }
  return created;
}

export async function getDelivery(pool: Pool, id: string) {
  const r = await pool.request().input('id', sql.UniqueIdentifier, id).query(`SELECT ${DCOLS} FROM dbo.webhook_deliveries WHERE id = @id`);
  return r.recordset[0] ? mapDelivery(r.recordset[0]) : null;
}

export async function listDeliveries(pool: Pool, tenantId: string, webhookId: string, limit = 50) {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .input('hook', sql.UniqueIdentifier, webhookId)
    .input('limit', sql.Int, limit)
    .query(`SELECT TOP (@limit) ${DCOLS} FROM dbo.webhook_deliveries
            WHERE tenant_id = @tenant AND webhook_id = @hook ORDER BY created_at DESC`);
  return r.recordset.map(mapDelivery);
}

export async function recordDeliveryAttempt(
  pool: Pool,
  id: string,
  outcome: { status: 'pending' | 'succeeded' | 'failed'; statusCode: number | null; error: string | null; retryInMs?: number },
) {
  await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .input('status', sql.VarChar(12), outcome.status)
    .input('code', sql.Int, outcome.statusCode)
    .input('err', sql.NVarChar(500), outcome.error?.slice(0, 500) ?? null)
    .input('retry', sql.Int, Math.ceil((outcome.retryInMs ?? 0) / 1000))
    .query(`
UPDATE dbo.webhook_deliveries
SET status = @status, attempts = attempts + 1, last_status_code = @code, last_error = @err,
    next_attempt_at = DATEADD(SECOND, @retry, SYSUTCDATETIME()),
    delivered_at = CASE WHEN @status = 'succeeded' THEN SYSUTCDATETIME() ELSE delivered_at END,
    updated_at = SYSUTCDATETIME()
WHERE id = @id AND status = 'pending'`);
}

export async function markDeliveriesEnqueued(pool: Pool, ids: string[]) {
  if (!ids.length) return;
  await pool
    .request()
    .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(ids))
    .query(`UPDATE dbo.webhook_deliveries SET enqueued_at = SYSUTCDATETIME()
            WHERE id IN (SELECT CAST(value AS UNIQUEIDENTIFIER) FROM OPENJSON(@ids))`);
}

/** Relay: pending deliveries that are due and not recently handed to Redis. */
export async function listDeliveriesToEnqueue(pool: Pool, limit = 200) {
  const r = await pool.request().input('limit', sql.Int, limit).query<{ id: string }>(`
SELECT TOP (@limit) id FROM dbo.webhook_deliveries
WHERE status = 'pending' AND next_attempt_at <= SYSUTCDATETIME()
  AND (enqueued_at IS NULL OR enqueued_at < DATEADD(MINUTE, -30, SYSUTCDATETIME()))
ORDER BY next_attempt_at`);
  return r.recordset.map((x) => lowerId(x.id)!);
}
