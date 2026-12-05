import { randomUUID } from 'node:crypto';
import { sql, withTransaction, isUniqueViolation, lowerId, type Pool } from '../db/pool.js';
import { sha256Hex } from '../crypto.js';

export type UserRole = 'user' | 'admin';
export type AuthUser = { id: string; tenantId: string; email: string; tenantName: string; role: UserRole };

export type AdminOverview = {
  tenants: number;
  users: number;
  admins: number;
  sessionsTotal: number;
  sessionsConnected: number;
  messagesTotal: number;
  messages24h: number;
  activeApiKeys: number;
  webhooks: number;
};

export type AdminUserRow = {
  id: string;
  tenantId: string;
  tenantName: string;
  email: string;
  role: UserRole;
  disabledAt: Date | null;
  createdAt: Date;
  sessionCount: number;
  connectedSessionCount: number;
  apiKeyCount: number;
  messageCount: number;
};

export type AdminSessionRow = {
  id: string;
  tenantId: string;
  tenantName: string;
  name: string;
  status: string;
  phoneNumber: string | null;
  displayName: string | null;
  lastError: string | null;
  connectedAt: Date | null;
  createdAt: Date;
};

export class EmailTakenError extends Error {}

export async function createTenantWithUser(
  pool: Pool,
  input: { email: string; passwordHash: string; company: string; role?: UserRole },
) {
  const tenantId = randomUUID();
  const userId = randomUUID();
  const role: UserRole = input.role ?? 'user';
  try {
    await withTransaction(pool, async (tx) => {
      await tx
        .request()
        .input('id', sql.UniqueIdentifier, tenantId)
        .input('name', sql.NVarChar(200), input.company)
        .query('INSERT INTO dbo.tenants (id, name) VALUES (@id, @name)');
      await tx
        .request()
        .input('id', sql.UniqueIdentifier, userId)
        .input('tenant', sql.UniqueIdentifier, tenantId)
        .input('email', sql.NVarChar(320), input.email)
        .input('hash', sql.VarChar(255), input.passwordHash)
        .input('role', sql.VarChar(20), role)
        .query('INSERT INTO dbo.users (id, tenant_id, email, password_hash, role) VALUES (@id, @tenant, @email, @hash, @role)');
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new EmailTakenError('email already registered');
    throw err;
  }
  return { userId, tenantId, role };
}

export async function findUserByEmail(pool: Pool, email: string) {
  const r = await pool
    .request()
    .input('email', sql.NVarChar(320), email)
    .query<{ id: string; tenant_id: string; password_hash: string; role: string; disabled_at: Date | null }>(
      'SELECT id, tenant_id, password_hash, role, disabled_at FROM dbo.users WHERE email = @email',
    );
  const row = r.recordset[0];
  return row
    ? {
        id: lowerId(row.id)!,
        tenantId: lowerId(row.tenant_id)!,
        passwordHash: row.password_hash,
        role: (row.role === 'admin' ? 'admin' : 'user') as UserRole,
        disabledAt: row.disabled_at,
      }
    : null;
}

export async function ensureAdminUser(
  pool: Pool,
  input: { email: string; passwordHash: string; company: string },
): Promise<'created' | 'promoted' | 'unchanged'> {
  const existing = await findUserByEmail(pool, input.email);
  if (!existing) {
    await createTenantWithUser(pool, { ...input, role: 'admin' });
    return 'created';
  }
  if (existing.role !== 'admin' || existing.disabledAt !== null) {
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, existing.id)
      .query("UPDATE dbo.users SET role = 'admin', disabled_at = NULL WHERE id = @id");
    return 'promoted';
  }
  return 'unchanged';
}

export async function createUserSession(pool: Pool, userId: string, token: string, ttlHours: number) {
  await pool
    .request()
    .input('id', sql.Char(64), sha256Hex(token))
    .input('user', sql.UniqueIdentifier, userId)
    .input('ttl', sql.Int, ttlHours)
    .query('INSERT INTO dbo.user_sessions (id, user_id, expires_at) VALUES (@id, @user, DATEADD(HOUR, @ttl, SYSUTCDATETIME()))');
  // Opportunistic cleanup of expired rows for this user.
  await pool
    .request()
    .input('user', sql.UniqueIdentifier, userId)
    .query('DELETE FROM dbo.user_sessions WHERE user_id = @user AND expires_at < SYSUTCDATETIME()');
}

export async function getUserBySessionToken(pool: Pool, token: string): Promise<AuthUser | null> {
  const r = await pool
    .request()
    .input('id', sql.Char(64), sha256Hex(token))
    .query<{ id: string; tenant_id: string; email: string; tenant_name: string; role: string; disabled_at: Date | null }>(`
SELECT u.id, u.tenant_id, u.email, t.name AS tenant_name, u.role, u.disabled_at
FROM dbo.user_sessions s
JOIN dbo.users u ON u.id = s.user_id
JOIN dbo.tenants t ON t.id = u.tenant_id
WHERE s.id = @id AND s.expires_at > SYSUTCDATETIME()`);
  const row = r.recordset[0];
  if (!row || row.disabled_at) return null;
  return {
    id: lowerId(row.id)!,
    tenantId: lowerId(row.tenant_id)!,
    email: row.email,
    tenantName: row.tenant_name,
    role: row.role === 'admin' ? 'admin' : 'user',
  };
}

export async function deleteUserSession(pool: Pool, token: string) {
  await pool.request().input('id', sql.Char(64), sha256Hex(token)).query('DELETE FROM dbo.user_sessions WHERE id = @id');
}

export async function getAdminOverview(pool: Pool): Promise<AdminOverview> {
  const r = await pool.request().query<{
    tenants: number;
    users: number;
    admins: number;
    sessions_total: number;
    sessions_connected: number;
    messages_total: number;
    messages_24h: number;
    active_api_keys: number;
    webhooks: number;
  }>(`
SELECT
  (SELECT COUNT(*) FROM dbo.tenants) AS tenants,
  (SELECT COUNT(*) FROM dbo.users) AS users,
  (SELECT COUNT(*) FROM dbo.users WHERE role = 'admin') AS admins,
  (SELECT COUNT(*) FROM dbo.wa_sessions WHERE deleted_at IS NULL) AS sessions_total,
  (SELECT COUNT(*) FROM dbo.wa_sessions WHERE deleted_at IS NULL AND status = 'connected') AS sessions_connected,
  (SELECT COUNT(*) FROM dbo.messages) AS messages_total,
  (SELECT COUNT(*) FROM dbo.messages WHERE created_at >= DATEADD(HOUR, -24, SYSUTCDATETIME())) AS messages_24h,
  (SELECT COUNT(*) FROM dbo.api_keys WHERE revoked_at IS NULL) AS active_api_keys,
  (SELECT COUNT(*) FROM dbo.webhooks) AS webhooks`);
  const x = r.recordset[0];
  return {
    tenants: x.tenants,
    users: x.users,
    admins: x.admins,
    sessionsTotal: x.sessions_total,
    sessionsConnected: x.sessions_connected,
    messagesTotal: x.messages_total,
    messages24h: x.messages_24h,
    activeApiKeys: x.active_api_keys,
    webhooks: x.webhooks,
  };
}

export async function listAdminUsers(pool: Pool): Promise<AdminUserRow[]> {
  const r = await pool.request().query<{
    id: string;
    tenant_id: string;
    tenant_name: string;
    email: string;
    role: string;
    disabled_at: Date | null;
    created_at: Date;
    session_count: number;
    connected_session_count: number;
    api_key_count: number;
    message_count: number;
  }>(`
SELECT
  u.id,
  u.tenant_id,
  t.name AS tenant_name,
  u.email,
  u.role,
  u.disabled_at,
  u.created_at,
  (SELECT COUNT(*) FROM dbo.wa_sessions s WHERE s.tenant_id = u.tenant_id AND s.deleted_at IS NULL) AS session_count,
  (SELECT COUNT(*) FROM dbo.wa_sessions s WHERE s.tenant_id = u.tenant_id AND s.deleted_at IS NULL AND s.status = 'connected') AS connected_session_count,
  (SELECT COUNT(*) FROM dbo.api_keys k WHERE k.tenant_id = u.tenant_id AND k.revoked_at IS NULL) AS api_key_count,
  (SELECT COUNT(*) FROM dbo.messages m WHERE m.tenant_id = u.tenant_id) AS message_count
FROM dbo.users u
JOIN dbo.tenants t ON t.id = u.tenant_id
ORDER BY u.created_at DESC`);
  return r.recordset.map((row) => ({
    id: lowerId(row.id)!,
    tenantId: lowerId(row.tenant_id)!,
    tenantName: row.tenant_name,
    email: row.email,
    role: row.role === 'admin' ? 'admin' : 'user',
    disabledAt: row.disabled_at,
    createdAt: row.created_at,
    sessionCount: row.session_count,
    connectedSessionCount: row.connected_session_count,
    apiKeyCount: row.api_key_count,
    messageCount: row.message_count,
  }));
}

export async function getAdminUserById(pool: Pool, userId: string): Promise<AdminUserRow | null> {
  const r = await pool
    .request()
    .input('id', sql.UniqueIdentifier, userId)
    .query<{
      id: string;
      tenant_id: string;
      tenant_name: string;
      email: string;
      role: string;
      disabled_at: Date | null;
      created_at: Date;
      session_count: number;
      connected_session_count: number;
      api_key_count: number;
      message_count: number;
    }>(`
SELECT
  u.id,
  u.tenant_id,
  t.name AS tenant_name,
  u.email,
  u.role,
  u.disabled_at,
  u.created_at,
  (SELECT COUNT(*) FROM dbo.wa_sessions s WHERE s.tenant_id = u.tenant_id AND s.deleted_at IS NULL) AS session_count,
  (SELECT COUNT(*) FROM dbo.wa_sessions s WHERE s.tenant_id = u.tenant_id AND s.deleted_at IS NULL AND s.status = 'connected') AS connected_session_count,
  (SELECT COUNT(*) FROM dbo.api_keys k WHERE k.tenant_id = u.tenant_id AND k.revoked_at IS NULL) AS api_key_count,
  (SELECT COUNT(*) FROM dbo.messages m WHERE m.tenant_id = u.tenant_id) AS message_count
FROM dbo.users u
JOIN dbo.tenants t ON t.id = u.tenant_id
WHERE u.id = @id`);
  const row = r.recordset[0];
  if (!row) return null;
  return {
    id: lowerId(row.id)!,
    tenantId: lowerId(row.tenant_id)!,
    tenantName: row.tenant_name,
    email: row.email,
    role: row.role === 'admin' ? 'admin' : 'user',
    disabledAt: row.disabled_at,
    createdAt: row.created_at,
    sessionCount: row.session_count,
    connectedSessionCount: row.connected_session_count,
    apiKeyCount: row.api_key_count,
    messageCount: row.message_count,
  };
}

export async function updateAdminUser(
  pool: Pool,
  userId: string,
  patch: { role?: UserRole; disabled?: boolean },
): Promise<boolean> {
  return withTransaction(pool, async (tx) => {
    const sets: string[] = [];
    const req = tx.request().input('id', sql.UniqueIdentifier, userId);
    if (patch.role !== undefined) {
      sets.push('role = @role');
      req.input('role', sql.VarChar(20), patch.role);
    }
    if (patch.disabled !== undefined) {
      sets.push(patch.disabled ? 'disabled_at = SYSUTCDATETIME()' : 'disabled_at = NULL');
    }
    if (!sets.length) return true;
    const res = await req.query(`UPDATE dbo.users SET ${sets.join(', ')} WHERE id = @id`);
    if (res.rowsAffected[0] === 0) return false;
    if (patch.disabled) {
      await tx.request().input('id', sql.UniqueIdentifier, userId).query('DELETE FROM dbo.user_sessions WHERE user_id = @id');
    }
    return true;
  });
}

export async function listAdminSessions(pool: Pool): Promise<AdminSessionRow[]> {
  const r = await pool.request().query<{
    id: string;
    tenant_id: string;
    tenant_name: string;
    name: string;
    status: string;
    phone_number: string | null;
    display_name: string | null;
    last_error: string | null;
    connected_at: Date | null;
    created_at: Date;
  }>(`
SELECT
  s.id,
  s.tenant_id,
  t.name AS tenant_name,
  s.name,
  s.status,
  s.phone_number,
  s.display_name,
  s.last_error,
  s.connected_at,
  s.created_at
FROM dbo.wa_sessions s
JOIN dbo.tenants t ON t.id = s.tenant_id
WHERE s.deleted_at IS NULL
ORDER BY s.created_at DESC`);
  return r.recordset.map((row) => ({
    id: lowerId(row.id)!,
    tenantId: lowerId(row.tenant_id)!,
    tenantName: row.tenant_name,
    name: row.name,
    status: row.status,
    phoneNumber: row.phone_number,
    displayName: row.display_name,
    lastError: row.last_error,
    connectedAt: row.connected_at,
    createdAt: row.created_at,
  }));
}
