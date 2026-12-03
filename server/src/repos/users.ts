import { randomUUID } from 'node:crypto';
import { sql, withTransaction, isUniqueViolation, lowerId, type Pool } from '../db/pool.js';
import { sha256Hex } from '../crypto.js';

export type AuthUser = { id: string; tenantId: string; email: string; tenantName: string };

export class EmailTakenError extends Error {}

export async function createTenantWithUser(pool: Pool, input: { email: string; passwordHash: string; company: string }) {
  const tenantId = randomUUID();
  const userId = randomUUID();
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
        .query('INSERT INTO dbo.users (id, tenant_id, email, password_hash) VALUES (@id, @tenant, @email, @hash)');
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new EmailTakenError('email already registered');
    throw err;
  }
  return { userId, tenantId };
}

export async function findUserByEmail(pool: Pool, email: string) {
  const r = await pool
    .request()
    .input('email', sql.NVarChar(320), email)
    .query<{ id: string; tenant_id: string; password_hash: string }>(
      'SELECT id, tenant_id, password_hash FROM dbo.users WHERE email = @email',
    );
  const row = r.recordset[0];
  return row ? { id: lowerId(row.id)!, tenantId: lowerId(row.tenant_id)!, passwordHash: row.password_hash } : null;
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
    .query<{ id: string; tenant_id: string; email: string; tenant_name: string }>(`
SELECT u.id, u.tenant_id, u.email, t.name AS tenant_name
FROM dbo.user_sessions s
JOIN dbo.users u ON u.id = s.user_id
JOIN dbo.tenants t ON t.id = u.tenant_id
WHERE s.id = @id AND s.expires_at > SYSUTCDATETIME()`);
  const row = r.recordset[0];
  return row ? { id: lowerId(row.id)!, tenantId: lowerId(row.tenant_id)!, email: row.email, tenantName: row.tenant_name } : null;
}

export async function deleteUserSession(pool: Pool, token: string) {
  await pool.request().input('id', sql.Char(64), sha256Hex(token)).query('DELETE FROM dbo.user_sessions WHERE id = @id');
}
