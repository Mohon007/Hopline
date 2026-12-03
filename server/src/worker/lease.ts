import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { sql, type Pool } from '../db/pool.js';

/**
 * Single-row lease in SQL Server. Only the holder may open WhatsApp connections, so even an
 * accidental second worker container never opens a second connection for the same number.
 */
export class WorkerLease {
  readonly owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  held = false;

  constructor(
    private readonly pool: Pool,
    readonly ttlSeconds = 45,
  ) {}

  /** Acquires or renews. Returns false if another live worker holds it. */
  async acquire(): Promise<boolean> {
    const r = await this.pool
      .request()
      .input('owner', sql.VarChar(100), this.owner)
      .input('ttl', sql.Int, this.ttlSeconds)
      .query(`
UPDATE dbo.worker_lease
SET owner = @owner, expires_at = DATEADD(SECOND, @ttl, SYSUTCDATETIME())
WHERE id = 1 AND (owner = @owner OR owner IS NULL OR expires_at < SYSUTCDATETIME())`);
    this.held = r.rowsAffected[0] === 1;
    return this.held;
  }

  async release() {
    if (!this.held) return;
    this.held = false;
    await this.pool
      .request()
      .input('owner', sql.VarChar(100), this.owner)
      .query('UPDATE dbo.worker_lease SET owner = NULL, expires_at = NULL WHERE id = 1 AND owner = @owner');
  }
}
