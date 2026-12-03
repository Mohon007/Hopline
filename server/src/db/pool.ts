import sql from 'mssql';
import type { Config } from '../config.js';

export { sql };
export type Pool = sql.ConnectionPool;
/** Anything that can create a request: the pool or an open transaction. */
export type Exec = sql.ConnectionPool | sql.Transaction;

export async function createPool(cfg: Config['db']): Promise<Pool> {
  if (cfg.driver === 'msnodesqlv8') {
    // Local Windows development only (ODBC / shared memory). Not installed in the Docker image.
    const mod = (await import('mssql/msnodesqlv8.js' as string)) as { default: typeof sql };
    const pool = new mod.default.ConnectionPool({
      connectionString: cfg.connectionString,
      pool: { max: cfg.poolMax },
    } as unknown as sql.config);
    await pool.connect();
    return pool;
  }
  const pool = new sql.ConnectionPool({
    server: cfg.host,
    port: cfg.port,
    database: cfg.name,
    user: cfg.user,
    password: cfg.password,
    pool: { max: cfg.poolMax, min: 0, idleTimeoutMillis: 30_000 },
    options: {
      encrypt: cfg.encrypt,
      trustServerCertificate: cfg.trustServerCertificate,
      enableArithAbort: true,
      useUTC: true,
    },
    connectionTimeout: 15_000,
    requestTimeout: 30_000,
  });
  pool.on('error', () => {
    /* surfaced through failing requests; keep the process alive */
  });
  await pool.connect();
  return pool;
}

/** Runs `fn` inside a transaction and commits, or rolls back on error. */
export async function withTransaction<T>(pool: Pool, fn: (tx: sql.Transaction) => Promise<T>): Promise<T> {
  const tx = pool.transaction();
  await tx.begin();
  try {
    const result = await fn(tx);
    await tx.commit();
    return result;
  } catch (err) {
    try {
      await tx.rollback();
    } catch {
      /* already rolled back by the server */
    }
    throw err;
  }
}

export function isUniqueViolation(err: unknown): boolean {
  const e = err as { number?: number; code?: number | string; originalError?: { info?: { number?: number }; code?: number } };
  const n = e?.number ?? e?.originalError?.info?.number ?? e?.originalError?.code;
  if (n === 2627 || n === 2601) return true;
  return /Violation of (UNIQUE KEY|PRIMARY KEY) constraint|Cannot insert duplicate key/i.test(String((err as Error)?.message));
}

export const lowerId = (v: string | null | undefined) => (v ? String(v).toLowerCase() : null);
