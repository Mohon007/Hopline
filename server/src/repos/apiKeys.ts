import { randomUUID } from 'node:crypto';
import { sql, lowerId, type Pool } from '../db/pool.js';
import { generateApiKey, hashApiKey } from '../crypto.js';

export type ApiKeyRow = {
  id: string;
  name: string;
  prefix: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
};

export async function listApiKeys(pool: Pool, tenantId: string): Promise<ApiKeyRow[]> {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .query(
      'SELECT id, name, key_prefix, created_at, last_used_at, revoked_at FROM dbo.api_keys WHERE tenant_id = @tenant ORDER BY created_at DESC',
    );
  return r.recordset.map((x) => ({
    id: lowerId(x.id)!,
    name: x.name,
    prefix: x.key_prefix,
    createdAt: x.created_at,
    lastUsedAt: x.last_used_at,
    revokedAt: x.revoked_at,
  }));
}

export async function countActiveApiKeys(pool: Pool, tenantId: string) {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .query<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.api_keys WHERE tenant_id = @tenant AND revoked_at IS NULL');
  return r.recordset[0].n;
}

/** Returns the plaintext key exactly once; only its SHA-256 hash is stored. */
export async function createApiKey(pool: Pool, tenantId: string, name: string) {
  const id = randomUUID();
  const { key, prefix, hash } = generateApiKey();
  await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .input('name', sql.NVarChar(100), name)
    .input('prefix', sql.VarChar(32), prefix)
    .input('hash', sql.Char(64), hash)
    .query('INSERT INTO dbo.api_keys (id, tenant_id, name, key_prefix, key_hash) VALUES (@id, @tenant, @name, @prefix, @hash)');
  return { id, key, prefix };
}

export async function revokeApiKey(pool: Pool, tenantId: string, id: string) {
  const r = await pool
    .request()
    .input('tenant', sql.UniqueIdentifier, tenantId)
    .input('id', sql.UniqueIdentifier, id)
    .query('UPDATE dbo.api_keys SET revoked_at = SYSUTCDATETIME() WHERE id = @id AND tenant_id = @tenant AND revoked_at IS NULL');
  return r.rowsAffected[0] === 1;
}

export async function findActiveApiKey(pool: Pool, plaintext: string) {
  const r = await pool
    .request()
    .input('hash', sql.Char(64), hashApiKey(plaintext))
    .query<{ id: string; tenant_id: string }>(
      'SELECT id, tenant_id FROM dbo.api_keys WHERE key_hash = @hash AND revoked_at IS NULL',
    );
  const row = r.recordset[0];
  return row ? { id: lowerId(row.id)!, tenantId: lowerId(row.tenant_id)! } : null;
}

export async function touchApiKey(pool: Pool, id: string) {
  await pool.request().input('id', sql.UniqueIdentifier, id).query('UPDATE dbo.api_keys SET last_used_at = SYSUTCDATETIME() WHERE id = @id');
}
