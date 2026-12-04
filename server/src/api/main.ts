/** API process: dashboard + public REST API. Never opens WhatsApp connections. */
import { loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { createPool } from '../db/pool.js';
import { assertSchemaCurrent } from '../db/migrate.js';
import { Encryptor, hashPassword } from '../crypto.js';
import { createRedis, Producer } from '../queue.js';
import { ensureAdminUser } from '../repos/users.js';
import { buildApp } from './app.js';

const cfg = loadConfig();
const logger = createLogger(cfg.logLevel, 'api');

async function main() {
  const pool = await createPool(cfg.db);
  await assertSchemaCurrent(pool);
  if (cfg.seedAdmin) {
    const action = await ensureAdminUser(pool, {
      email: cfg.seedAdmin.email,
      passwordHash: await hashPassword(cfg.seedAdmin.password),
      company: cfg.seedAdmin.company,
    });
    logger.info({ email: cfg.seedAdmin.email, action }, 'admin account ensured');
  }
  const redis = createRedis(cfg.redisUrl, 'producer');
  const producer = new Producer(redis, cfg.queuePrefix, cfg.webhook.maxAttempts);
  const app = await buildApp({ config: cfg, pool, enc: new Encryptor(cfg.encryptionKey), logger, producer, redis });
  await app.listen({ host: cfg.host, port: cfg.port });

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'shutting down');
    setTimeout(() => process.exit(1), 15_000).unref();
    await app.close(); // stops accepting, waits for in-flight requests
    await producer.close();
    redis.disconnect();
    await pool.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ errMessage: (err as Error).message }, 'api failed to start');
  process.exit(1);
});
