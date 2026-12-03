import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { loadConfig, type Config } from '../src/config.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { migrateUp } from '../src/db/migrate.js';
import { createLogger } from '../src/logger.js';

/**
 * Integration tests need a real SQL Server database that they may wipe.
 * - Windows dev box: defaults to the local default instance, database HoplineTest, via ODBC.
 * - Elsewhere: set TEST_DB_DRIVER=tedious and TEST_DB_HOST/PORT/NAME/USER/PASSWORD.
 * If the database is unreachable, the integration suites are skipped (unit tests still run).
 */
export function testEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const driver = process.env.TEST_DB_DRIVER ?? (process.platform === 'win32' ? 'msnodesqlv8' : 'tedious');
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:1', // unreachable on purpose by default
    DB_DRIVER: driver,
    DB_CONNECTION_STRING:
      process.env.TEST_DB_CONNECTION_STRING ??
      'Driver={ODBC Driver 17 for SQL Server};Server=(local);Database=HoplineTest;Trusted_Connection=yes;',
    DB_HOST: process.env.TEST_DB_HOST ?? '127.0.0.1',
    DB_PORT: process.env.TEST_DB_PORT ?? '1433',
    DB_NAME: process.env.TEST_DB_NAME ?? 'HoplineTest',
    DB_USER: process.env.TEST_DB_USER ?? 'sa',
    // Placeholder keeps config validation happy while the suites are being collected; tryConnect() still
    // skips them when TEST_DB_PASSWORD is unset.
    DB_PASSWORD: process.env.TEST_DB_PASSWORD ?? 'not-set',
    DB_TRUST_SERVER_CERT: 'true',
    COOKIE_SECURE: 'false',
    ...overrides,
  };
}

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig(testEnv(overrides));
}

export async function tryConnect(): Promise<Pool | null> {
  try {
    const cfg = testConfig();
    if (cfg.db.driver === 'tedious' && !process.env.TEST_DB_PASSWORD) return null;
    return await createPool(cfg.db);
  } catch {
    return null;
  }
}

export async function resetDatabase(pool: Pool) {
  await pool.request().batch(`
DROP TABLE IF EXISTS dbo.webhook_deliveries, dbo.webhooks, dbo.messages, dbo.wa_auth_store, dbo.api_keys,
  dbo.user_sessions, dbo.users, dbo.wa_sessions, dbo.tenants, dbo.worker_lease, dbo.schema_migrations;`);
  await migrateUp(pool, () => undefined);
}

/** A logger that captures every line, to assert secrets never reach the logs. */
export function captureLogger(name = 'test') {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { logger: createLogger('trace', name, stream), lines };
}
