import { sql, type Pool } from '../db/pool.js';
import type { Encryptor } from '../crypto.js';

/**
 * Encrypted key/value store for Baileys credentials and Signal keys.
 * Each value is AES-256-GCM encrypted with associated data "<session>/<category>/<id>",
 * so a row copied to another session or key fails to decrypt.
 */
export class AuthStore {
  constructor(
    private readonly pool: Pool,
    private readonly enc: Encryptor,
  ) {}

  private aad(sessionId: string, category: string, id: string) {
    return `${sessionId.toLowerCase()}/${category}/${id}`;
  }

  async read(sessionId: string, category: string, ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const r = await this.pool
        .request()
        .input('session', sql.UniqueIdentifier, sessionId)
        .input('category', sql.VarChar(40), category)
        .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(chunk))
        .query<{ item_id: string; value: Buffer }>(`
SELECT item_id, value FROM dbo.wa_auth_store
WHERE session_id = @session AND category = @category
  AND item_id IN (SELECT CAST(value AS VARCHAR(400)) FROM OPENJSON(@ids))`);
      for (const row of r.recordset) {
        out.set(row.item_id, this.enc.decryptString(Buffer.from(row.value), this.aad(sessionId, category, row.item_id)));
      }
    }
    return out;
  }

  /** Upserts (value is a string) or deletes (value is null) many items in one transaction. */
  async write(sessionId: string, items: { category: string; id: string; value: string | null }[]) {
    if (!items.length) return;
    const upserts = items
      .filter((i) => i.value !== null)
      .map((i) => ({ c: i.category, i: i.id, v: this.enc.encryptString(i.value!, this.aad(sessionId, i.category, i.id)).toString('hex') }));
    const deletes = items.filter((i) => i.value === null).map((i) => ({ c: i.category, i: i.id }));
    const tx = this.pool.transaction();
    await tx.begin();
    try {
      for (let k = 0; k < upserts.length; k += 200) {
        await tx
          .request()
          .input('session', sql.UniqueIdentifier, sessionId)
          .input('rows', sql.NVarChar(sql.MAX), JSON.stringify(upserts.slice(k, k + 200)))
          .query(`
MERGE dbo.wa_auth_store WITH (HOLDLOCK) AS t
USING (
  SELECT c, i, CONVERT(VARBINARY(MAX), v, 2) AS v
  FROM OPENJSON(@rows) WITH (c VARCHAR(40) '$.c', i VARCHAR(400) '$.i', v VARCHAR(MAX) '$.v')
) AS s
ON t.session_id = @session AND t.category = s.c AND t.item_id = s.i
WHEN MATCHED THEN UPDATE SET value = s.v, updated_at = SYSUTCDATETIME()
WHEN NOT MATCHED THEN INSERT (session_id, category, item_id, value) VALUES (@session, s.c, s.i, s.v);`);
      }
      for (let k = 0; k < deletes.length; k += 500) {
        await tx
          .request()
          .input('session', sql.UniqueIdentifier, sessionId)
          .input('rows', sql.NVarChar(sql.MAX), JSON.stringify(deletes.slice(k, k + 500)))
          .query(`
DELETE t FROM dbo.wa_auth_store t
JOIN OPENJSON(@rows) WITH (c VARCHAR(40) '$.c', i VARCHAR(400) '$.i') s ON t.category = s.c AND t.item_id = s.i
WHERE t.session_id = @session`);
      }
      await tx.commit();
    } catch (err) {
      await tx.rollback().catch(() => {});
      throw err;
    }
  }

  async clear(sessionId: string) {
    await this.pool.request().input('session', sql.UniqueIdentifier, sessionId).query('DELETE FROM dbo.wa_auth_store WHERE session_id = @session');
  }

  async hasCreds(sessionId: string) {
    const r = await this.pool
      .request()
      .input('session', sql.UniqueIdentifier, sessionId)
      .query<{ n: number }>(`SELECT COUNT(*) AS n FROM dbo.wa_auth_store WHERE session_id = @session AND category = 'creds'`);
    return r.recordset[0].n > 0;
  }
}
