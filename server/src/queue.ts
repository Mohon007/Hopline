import { Queue, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';

export const QUEUES = {
  send: 'send-message',
  webhook: 'webhook-delivery',
  control: 'session-control',
} as const;

export const SEND_JOB_OPTS: JobsOptions = {
  attempts: 8,
  backoff: { type: 'exponential', delay: 5000 }, // ~21 minutes in total while a number reconnects
  removeOnComplete: { age: 3600, count: 10_000 },
  removeOnFail: { age: 24 * 3600 },
};

export const webhookJobOpts = (maxAttempts: number): JobsOptions => ({
  attempts: maxAttempts,
  backoff: { type: 'exponential', delay: 10_000 },
  removeOnComplete: { age: 3600, count: 10_000 },
  removeOnFail: { age: 24 * 3600 },
});

/**
 * Redis connection. Producers (the API) fail fast when Redis is down, because SQL is the
 * durable record and the worker's outbox relay re-enqueues later. Workers wait and retry.
 */
export function createRedis(url: string, role: 'producer' | 'worker') {
  const redis = new Redis(url, {
    maxRetriesPerRequest: role === 'worker' ? null : 1,
    enableOfflineQueue: role === 'worker',
    connectTimeout: 5000,
    retryStrategy: (times) => Math.min(times * 500, 5000),
  });
  redis.on('error', () => {
    /* reported through failing commands and readiness checks */
  });
  return redis;
}

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('redis timeout')), ms).unref())]);

export class Producer {
  readonly send: Queue;
  readonly webhook: Queue;
  readonly control: Queue;

  constructor(
    connection: Redis,
    prefix: string,
    private readonly webhookMaxAttempts: number,
  ) {
    this.send = new Queue(QUEUES.send, { connection, prefix });
    this.webhook = new Queue(QUEUES.webhook, { connection, prefix });
    this.control = new Queue(QUEUES.control, { connection, prefix });
    for (const q of [this.send, this.webhook, this.control]) q.on('error', () => undefined);
  }

  /** Returns the ids that reached Redis. jobId = message id, so duplicates are ignored. */
  async enqueueSends(ids: string[]): Promise<string[]> {
    const ok: string[] = [];
    for (const id of ids) {
      try {
        await withTimeout(this.send.add('send', { messageId: id }, { ...SEND_JOB_OPTS, jobId: id }), 2000);
        ok.push(id);
      } catch {
        /* Redis unavailable: the SQL row stays queued and the relay retries */
      }
    }
    return ok;
  }

  async enqueueWebhooks(ids: string[]): Promise<string[]> {
    const ok: string[] = [];
    for (const id of ids) {
      try {
        await withTimeout(this.webhook.add('deliver', { deliveryId: id }, { ...webhookJobOpts(this.webhookMaxAttempts), jobId: id }), 2000);
        ok.push(id);
      } catch {
        /* relay retries */
      }
    }
    return ok;
  }

  /** Asks the worker to reconcile a session now (the worker also reconciles periodically). */
  async nudgeSession(sessionId: string) {
    try {
      await withTimeout(this.control.add('reconcile', { sessionId }, { removeOnComplete: true, removeOnFail: true }), 2000);
      return true;
    } catch {
      return false;
    }
  }

  async close() {
    await Promise.allSettled([this.send.close(), this.webhook.close(), this.control.close()]);
  }
}
