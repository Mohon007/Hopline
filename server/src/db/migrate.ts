/**
 * Versioned SQL migrations. Never run automatically: operators run
 *   node dist/db/migrate.js status
 *   node dist/db/migrate.js up
 *   node dist/db/migrate.js check   (exit 3 if anything is pending)
 * Files live in ./migrations as NNNN_name.sql; batches are separated by lines containing only "GO".
 */
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { sha256Hex } from '../crypto.js';
import { createPool, sql, type Pool } from './pool.js';
import { loadConfig } from '../config.js';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

type MigrationFile = { version: number; name: string; checksum: string; sql: string };

export async function readMigrations(dir = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[\w-]+\.sql$/.test(f)).sort();
  const out: MigrationFile[] = [];
  for (const f of files) {
    const text = (await readFile(path.join(dir, f), 'utf8')).replace(/\r\n/g, '\n');
    out.push({ version: Number(f.slice(0, 4)), name: f, checksum: sha256Hex(text), sql: text });
  }
  return out;
}

async function ensureTable(pool: Pool) {
  await pool.request().query(`
IF OBJECT_ID('dbo.schema_migrations', 'U') IS NULL
CREATE TABLE dbo.schema_migrations (
  version INT NOT NULL CONSTRAINT pk_schema_migrations PRIMARY KEY,
  name NVARCHAR(200) NOT NULL,
  checksum CHAR(64) NOT NULL,
  applied_at DATETIME2(3) NOT NULL CONSTRAINT df_schema_migrations_applied DEFAULT SYSUTCDATETIME()
);`);
}

async function applied(pool: Pool) {
  const exists = await pool.request().query<{ n: number }>(`SELECT CASE WHEN OBJECT_ID('dbo.schema_migrations','U') IS NULL THEN 0 ELSE 1 END AS n`);
  if (!exists.recordset[0].n) return new Map<number, { name: string; checksum: string }>();
  const r = await pool.request().query<{ version: number; name: string; checksum: string }>(
    'SELECT version, name, checksum FROM dbo.schema_migrations ORDER BY version',
  );
  return new Map(r.recordset.map((x) => [x.version, { name: x.name, checksum: x.checksum }]));
}

export async function migrationStatus(pool: Pool, dir = MIGRATIONS_DIR) {
  const files = await readMigrations(dir);
  const done = await applied(pool);
  const mismatched = files.filter((f) => done.has(f.version) && done.get(f.version)!.checksum !== f.checksum).map((f) => f.name);
  const pending = files.filter((f) => !done.has(f.version)).map((f) => f.name);
  return { files: files.map((f) => f.name), applied: [...done.values()].map((d) => d.name), pending, mismatched };
}

/** Throws if the database schema is behind the code. Used by the API and worker at startup. */
export async function assertSchemaCurrent(pool: Pool) {
  const s = await migrationStatus(pool);
  if (s.mismatched.length) throw new Error(`Applied migrations were modified: ${s.mismatched.join(', ')}`);
  if (s.pending.length) {
    throw new Error(
      `Database schema is out of date. Pending migrations: ${s.pending.join(', ')}. ` +
        `Run "node dist/db/migrate.js up" (see README) and restart.`,
    );
  }
}

export async function migrateUp(pool: Pool, log: (m: string) => void = console.log, dir = MIGRATIONS_DIR) {
  await ensureTable(pool);
  const files = await readMigrations(dir);
  const done = await applied(pool);
  for (const f of files) {
    const prev = done.get(f.version);
    if (prev) {
      if (prev.checksum !== f.checksum) throw new Error(`Migration ${f.name} was modified after it was applied`);
      continue;
    }
    const batches = f.sql.split(/^\s*GO\s*$/im).map((b) => b.trim()).filter(Boolean);
    const tx = pool.transaction();
    await tx.begin();
    try {
      for (const b of batches) await tx.request().batch(b);
      await tx
        .request()
        .input('version', sql.Int, f.version)
        .input('name', sql.NVarChar(200), f.name)
        .input('checksum', sql.Char(64), f.checksum)
        .query('INSERT INTO dbo.schema_migrations (version, name, checksum) VALUES (@version, @name, @checksum)');
      await tx.commit();
      log(`applied ${f.name}`);
    } catch (err) {
      await tx.rollback().catch(() => {});
      throw new Error(`Migration ${f.name} failed and was rolled back: ${(err as Error).message}`);
    }
  }
}

async function main() {
  const cmd = process.argv[2] ?? 'status';
  const cfg = loadConfig();
  const pool = await createPool(cfg.db);
  try {
    if (cmd === 'up') {
      await migrateUp(pool);
      console.log('database is up to date');
    } else if (cmd === 'status') {
      const s = await migrationStatus(pool);
      console.log(JSON.stringify({ applied: s.applied, pending: s.pending, mismatched: s.mismatched }, null, 2));
      if (s.mismatched.length) process.exitCode = 2;
    } else if (cmd === 'check') {
      // For deploy scripts: exit 0 only when nothing is pending.
      const s = await migrationStatus(pool);
      if (s.pending.length || s.mismatched.length) {
        console.error(`pending: ${s.pending.join(', ') || '-'}; modified: ${s.mismatched.join(', ') || '-'}`);
        process.exitCode = 3;
      } else console.log('schema is current');
    } else {
      console.error('usage: migrate.js [status|up|check]');
      process.exitCode = 64;
    }
  } finally {
    await pool.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
