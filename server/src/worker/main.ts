/**
 * Worker process: the ONLY process that opens WhatsApp connections.
 * - holds the SQL lease (one active worker at a time)
 * - restores sessions after restart, reconciles customer requests
 * - sends queued messages, applies receipts, stores inbound messages
 * - delivers webhooks
 * - relays SQL rows that never reached Redis (outbox)
 */
import http from 'node:http';
import { Worker, type Job } from 'bullmq';
import { loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { createPool } from '../db/pool.js';
import { assertSchemaCurrent } from '../db/migrate.js';
import { Encryptor } from '../crypto.js';
import { AuthStore } from '../repos/authStore.js';
import { createRedis, Producer, QUEUES } from '../queue.js';
import { SessionManager } from './sessionManager.js';
import { createEventHandlers } from './events.js';
import { Pacer, processSend, SessionNotReadyError } from './sendProcessor.js';
import { processDelivery, RetryableDeliveryError } from '../webhooks/deliver.js';
import { WorkerLease } from './lease.js';
import { listMessagesToEnqueue, markEnqueued, recoverInterruptedSends, getMessageById } from '../repos/messages.js';
import { listDeliveriesToEnqueue, markDeliveriesEnqueued } from '../repos/webhooks.js';

const cfg = loadConfig();
const logger = createLogger(cfg.logLevel, 'worker');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const pool = await createPool(cfg.db);
  await assertSchemaCurrent(pool);
  const enc = new Encryptor(cfg.encryptionKey);
  const lease = new WorkerLease(pool);

  // ---- health endpoint (internal only, used by the container health check) ----
  let lastSqlOk = Date.now();
  let shuttingDown = false;
  let manager: SessionManager | undefined;
  const health = http.createServer((req, res) => {
    const ok = !shuttingDown && lease.held && Date.now() - lastSqlOk < 60_000;
    res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok, lease: lease.held, sessions: manager?.runningCount() ?? 0 }));
  });
  health.listen(cfg.workerHealthPort, '0.0.0.0');

  // ---- wait for the lease ----
  while (!(await lease.acquire())) {
    logger.warn('another worker holds the lease; waiting');
    await sleep(10_000);
  }
  logger.info({ owner: lease.owner }, 'worker lease acquired');

  const redis = createRedis(cfg.redisUrl, 'worker');
  const producerRedis = createRedis(cfg.redisUrl, 'producer');
  const producer = new Producer(producerRedis, cfg.queuePrefix, cfg.webhook.maxAttempts);

  const events = createEventHandlers({
    pool,
    logger,
    enqueueWebhooks: (ids) => producer.enqueueWebhooks(ids),
  });

  const mgr = new SessionManager({
    pool,
    authStore: new AuthStore(pool, enc),
    logger,
    appName: cfg.appName,
    canConnect: () => lease.held && !shuttingDown,
    onIncoming: events.onIncoming,
    onReceipt: events.onReceipt,
  });
  manager = mgr;
  await mgr.init();

  // Anything left in 'sending' was interrupted by the previous run: mark unknown, never resend.
  const interrupted = await recoverInterruptedSends(pool, 0);
  for (const m of interrupted) {
    const row = await getMessageById(pool, m.id);
    if (row) await events.emitStatus(row).catch(() => undefined);
  }
  if (interrupted.length) logger.warn({ count: interrupted.length }, 'marked interrupted sends as unknown');

  // Restore sessions (staggered).
  await mgr.reconcileAll();

  const pacer = new Pacer(cfg.send.minIntervalMs);
  const sendWorker = new Worker(
    QUEUES.send,
    async (job: Job<{ messageId: string }>) => {
      const isLast = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      return processSend(
        { pool, pacer, logger, emitStatus: events.emitStatus, getSocket: (id) => mgr.getOpenSocket(id) },
        job.data.messageId,
        isLast,
      );
    },
    { connection: redis, prefix: cfg.queuePrefix, concurrency: cfg.send.concurrency },
  );
  sendWorker.on('failed', (job, err) => {
    if (!(err instanceof SessionNotReadyError)) logger.error({ jobId: job?.id, errMessage: err.message }, 'send job failed');
  });

  const webhookWorker = new Worker(
    QUEUES.webhook,
    async (job: Job<{ deliveryId: string }>) => {
      const isLast = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      return processDelivery({ pool, enc, appName: cfg.appName, timeoutMs: cfg.webhook.timeoutMs }, job.data.deliveryId, isLast);
    },
    { connection: redis, prefix: cfg.queuePrefix, concurrency: 8 },
  );
  webhookWorker.on('failed', (job, err) => {
    if (!(err instanceof RetryableDeliveryError)) logger.error({ jobId: job?.id, errMessage: err.message }, 'webhook job failed');
  });

  const controlWorker = new Worker(
    QUEUES.control,
    async (job: Job<{ sessionId: string }>) => mgr.reconcile(job.data.sessionId),
    { connection: redis, prefix: cfg.queuePrefix, concurrency: 4 },
  );
  for (const w of [sendWorker, webhookWorker, controlWorker]) w.on('error', () => undefined);

  // ---- periodic loops ----
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, name: string, fn: () => Promise<void>) => {
    let running = false;
    const t = setInterval(async () => {
      if (running || shuttingDown) return;
      running = true;
      try {
        await fn();
      } catch (err) {
        logger.error({ loop: name, errMessage: (err as Error).message }, 'background loop failed');
      } finally {
        running = false;
      }
    }, ms);
    timers.push(t);
  };

  every(10_000, 'lease', async () => {
    try {
      const ok = await lease.acquire();
      lastSqlOk = Date.now();
      if (!ok) {
        logger.fatal('worker lease lost to another worker; closing all connections and exiting');
        await mgr.dropAll();
        process.exit(1);
      }
    } catch (err) {
      logger.error({ errMessage: (err as Error).message }, 'lease renewal failed (SQL unavailable?)');
    }
  });
  every(30_000, 'reconcile', () => mgr.reconcileAll());
  every(10_000, 'outbox', async () => {
    const msgIds = await listMessagesToEnqueue(pool);
    if (msgIds.length) await markEnqueued(pool, await producer.enqueueSends(msgIds));
    const deliveryIds = await listDeliveriesToEnqueue(pool);
    if (deliveryIds.length) await markDeliveriesEnqueued(pool, await producer.enqueueWebhooks(deliveryIds));
  });
  every(60_000, 'stale-sends', async () => {
    // Safety net: a send stuck in 'sending' for 5 minutes is treated as interrupted.
    for (const m of await recoverInterruptedSends(pool, 300)) {
      const row = await getMessageById(pool, m.id);
      if (row) await events.emitStatus(row).catch(() => undefined);
    }
  });

  logger.info('worker ready');

  // ---- graceful shutdown ----
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    timers.forEach(clearInterval);
    const force = setTimeout(() => {
      logger.error('forced exit after timeout');
      process.exit(1);
    }, 40_000);
    force.unref();
    // Finish in-flight jobs, then close sockets (without logging out), flush credentials.
    await Promise.allSettled([sendWorker.close(), webhookWorker.close(), controlWorker.close()]);
    await mgr.shutdown();
    await lease.release().catch(() => undefined);
    await producer.close();
    redis.disconnect();
    producerRedis.disconnect();
    await pool.close().catch(() => undefined);
    health.close();
    logger.info('bye');
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}


process.on('unhandledRejection', (err) => logger.error({ errMessage: (err as Error)?.message }, 'unhandled rejection'));
main().catch((err) => {
  logger.fatal({ errMessage: (err as Error).message }, 'worker failed to start');
  process.exit(1);
});
