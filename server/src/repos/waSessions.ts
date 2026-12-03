import { randomUUID } from 'node:crypto';
import { sql, lowerId, type Exec, type Pool } from '../db/pool.js';

export const SESSION_STATUSES = [
  'new', // created, never started
  'connecting', // worker is opening the connection
  'qr', // waiting for the customer to scan
  'qr_timeout', // QR codes expired without a scan
  'connected',
  'reconnecting', // temporary disconnect, retrying with backoff
  'logged_out', // device unlinked (or customer disconnected): scan QR again
  'stopped',
  'failed',
] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export type WaSessionRow = {
  id: string;
  tenantId: string;
  name: string;
  status: SessionStatus;
  desiredState: 'running' | 'stopped';
  pendingAction: string | null;
  phoneNumber: string | null;
  waJid: string | null;
  displayName: string | null;
  qrCode: string | null;
  qrExpiresAt: Date | null;
  lastError: string | null;
  connectedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
};

const COLS = `id, tenant_id, name, status, desired_state, pending_action, phone_number, wa_jid, display_name,
  qr_code, qr_expires_at, last_error, connected_at, created_at, updated_at, deleted_at`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function map(r: any): WaSessionRow {
  return {
    id: lowerId(r.id)!,
    tenantId: lowerId(r.tenant_id)!,
    name: r.name,
    status: r.status,
    desiredState: r.desired_state,
    pendingAction: r.pending_action,
    phoneNumber: r.phone_number,
    waJid: r.wa_jid,
    displayName: r.display_name,
    qrCode: r.qr_code,
    qrExpiresAt: r.qr_expires_at,
    lastError: r.last_error,
    connectedAt: r.connected_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at,
  };
}

// ---------------- tenant-scoped (dashboard / API) ----------------

export async function listSessions(pool: Pool, tenantId: string) {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .query(`SELECT ${COLS} FROM dbo.wa_sessions WHERE tenant_id = @tenant AND deleted_at IS NULL ORDER BY created_at`);
  return r.recordset.map(map);
}

export async function getSessionForTenant(exec: Exec, tenantId: string, id: string) {
  const r = await exec
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .input('id', sql.UniqueIdentifier, id)
    .query(`SELECT ${COLS} FROM dbo.wa_sessions WHERE id = @id AND tenant_id = @tenant AND deleted_at IS NULL`);
  return r.recordset[0] ? map(r.recordset[0]) : null;
}

export async function countSessions(pool: Pool, tenantId: string) {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .query<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.wa_sessions WHERE tenant_id = @tenant AND deleted_at IS NULL');
  return r.recordset[0].n;
}

export async function createSession(pool: Pool, tenantId: string, name: string) {
  const id = randomUUID();
  await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .input('name', sql.NVarChar(100), name)
    .query(`INSERT INTO dbo.wa_sessions (id, tenant_id, name) VALUES (@id, @tenant, @name)`);
  return (await getSessionForTenant(pool, tenantId, id))!;
}

/** Customer asked to connect (or to show a fresh QR). */
export async function requestConnect(pool: Pool, tenantId: string, id: string) {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .input('id', sql.UniqueIdentifier, id)
    .query(`
UPDATE dbo.wa_sessions
SET desired_state = 'running',
    status = CASE WHEN status IN ('connected', 'qr', 'reconnecting') THEN status ELSE 'connecting' END,
    last_error = NULL, updated_at = SYSUTCDATETIME()
WHERE id = @id AND tenant_id = @tenant AND deleted_at IS NULL AND pending_action IS NULL`);
  return r.rowsAffected[0] === 1;
}

/** Customer asked to unlink the device. The worker performs the logout. */
export async function requestLogout(pool: Pool, tenantId: string, id: string) {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .input('id', sql.UniqueIdentifier, id)
    .query(`
UPDATE dbo.wa_sessions
SET desired_state = 'stopped', pending_action = 'logout', updated_at = SYSUTCDATETIME()
WHERE id = @id AND tenant_id = @tenant AND deleted_at IS NULL`);
  return r.rowsAffected[0] === 1;
}

export async function softDeleteSession(pool: Pool, tenantId: string, id: string) {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .input('id', sql.UniqueIdentifier, id)
    .query(`
UPDATE dbo.wa_sessions
SET desired_state = 'stopped', pending_action = 'logout', deleted_at = SYSUTCDATETIME(),
    qr_code = NULL, updated_at = SYSUTCDATETIME()
WHERE id = @id AND tenant_id = @tenant AND deleted_at IS NULL`);
  return r.rowsAffected[0] === 1;
}

// ---------------- worker side ----------------

export async function getSessionById(exec: Exec, id: string) {
  const r = await exec.request().input('id', sql.UniqueIdentifier, id).query(`SELECT ${COLS} FROM dbo.wa_sessions WHERE id = @id`);
  return r.recordset[0] ? map(r.recordset[0]) : null;
}

/** Sessions the worker should be running or acting on. */
export async function listSessionsNeedingWorker(pool: Pool) {
  const r = await pool.request().query(`
SELECT ${COLS} FROM dbo.wa_sessions
WHERE (desired_state = 'running' AND deleted_at IS NULL) OR pending_action IS NOT NULL`);
  return r.recordset.map(map);
}

type StatusPatch = {
  status?: SessionStatus;
  desiredState?: 'running' | 'stopped';
  lastError?: string | null;
  qrCode?: string | null;
  qrExpiresAt?: Date | null;
  phoneNumber?: string | null;
  waJid?: string | null;
  displayName?: string | null;
  connectedAt?: Date | null;
  pendingAction?: null;
};

export async function patchSession(pool: Pool, id: string, patch: StatusPatch) {
  const sets: string[] = ['updated_at = SYSUTCDATETIME()'];
  const req = pool.request().input('id', sql.UniqueIdentifier, id);
  const add = (col: string, name: string, type: sql.ISqlType | (() => sql.ISqlType), value: unknown) => {
    sets.push(`${col} = @${name}`);
    req.input(name, type, value);
  };
  if (patch.status !== undefined) add('status', 'status', sql.VarChar(20), patch.status);
  if (patch.desiredState !== undefined) add('desired_state', 'desired', sql.VarChar(10), patch.desiredState);
  if (patch.lastError !== undefined) add('last_error', 'err', sql.NVarChar(500), patch.lastError?.slice(0, 500) ?? null);
  if (patch.qrCode !== undefined) add('qr_code', 'qr', sql.NVarChar(1000), patch.qrCode);
  if (patch.qrExpiresAt !== undefined) add('qr_expires_at', 'qrexp', sql.DateTime2(3), patch.qrExpiresAt);
  if (patch.phoneNumber !== undefined) add('phone_number', 'phone', sql.VarChar(20), patch.phoneNumber);
  if (patch.waJid !== undefined) add('wa_jid', 'jid', sql.VarChar(100), patch.waJid);
  if (patch.displayName !== undefined) add('display_name', 'dname', sql.NVarChar(200), patch.displayName);
  if (patch.connectedAt !== undefined) add('connected_at', 'conn', sql.DateTime2(3), patch.connectedAt);
  if (patch.pendingAction === null) sets.push('pending_action = NULL');
  await req.query(`UPDATE dbo.wa_sessions SET ${sets.join(', ')} WHERE id = @id`);
}

/** Another live session (any tenant) already linked to this phone number. */
export async function findOtherActiveSessionByPhone(pool: Pool, sessionId: string, phone: string) {
  const r = await pool
    .request()
    .input('id', sql.UniqueIdentifier, sessionId)
    .input('phone', sql.VarChar(20), phone)
    .query<{ id: string }>(`
SELECT TOP 1 id FROM dbo.wa_sessions
WHERE phone_number = @phone AND id <> @id AND deleted_at IS NULL
  AND status IN ('connected', 'reconnecting', 'connecting') AND desired_state = 'running'`);
  return r.recordset[0] ? lowerId(r.recordset[0].id) : null;
}
