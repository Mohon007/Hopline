import type { Pool } from '../db/pool.js';
import { signWebhook, type Encryptor } from '../crypto.js';
import { getDelivery, getWebhookTarget, recordDeliveryAttempt } from '../repos/webhooks.js';
import { PermanentWebhookError, safePost } from './safeHttp.js';

export type PostFn = (url: string, body: string, headers: Record<string, string>) => Promise<{ status: number }>;

export class RetryableDeliveryError extends Error {}

export const HEADER = {
  id: 'Hopline-Event-Id',
  type: 'Hopline-Event-Type',
  timestamp: 'Hopline-Timestamp',
  signature: 'Hopline-Signature',
} as const;

export function buildSignedHeaders(appName: string, secret: string, eventId: string, eventType: string, body: string, now = Date.now()) {
  const ts = Math.floor(now / 1000);
  return {
    'content-type': 'application/json',
    'user-agent': `${appName.replace(/[^\w.-]/g, '')}-Webhooks/1.0`,
    [HEADER.id]: eventId,
    [HEADER.type]: eventType,
    [HEADER.timestamp]: String(ts),
    [HEADER.signature]: `t=${ts},v1=${signWebhook(secret, ts, eventId, body)}`,
  };
}

const isTemporaryStatus = (s: number) => s >= 500 || s === 408 || s === 429;

/**
 * Delivers one webhook event. Returns normally when the delivery is finished (succeeded or
 * permanently failed) and throws RetryableDeliveryError when BullMQ should retry with backoff.
 */
export async function processDelivery(
  deps: { pool: Pool; enc: Encryptor; appName: string; timeoutMs: number; post?: PostFn },
  deliveryId: string,
  isLastAttempt: boolean,
): Promise<'succeeded' | 'failed' | 'skipped'> {
  const d = await getDelivery(deps.pool, deliveryId);
  if (!d || d.status !== 'pending') return 'skipped';
  const target = await getWebhookTarget(deps.pool, deps.enc, d.webhookId);
  if (!target) return 'skipped';
  if (!target.enabled) {
    await recordDeliveryAttempt(deps.pool, d.id, { status: 'failed', statusCode: null, error: 'Webhook is disabled' });
    return 'failed';
  }
  const post: PostFn = deps.post ?? ((url, body, headers) => safePost(url, body, headers, { timeoutMs: deps.timeoutMs }));
  const headers = buildSignedHeaders(deps.appName, target.secret, d.id, d.eventType, d.payload);

  let error: string;
  let statusCode: number | null = null;
  try {
    const res = await post(target.url, d.payload, headers);
    statusCode = res.status;
    if (res.status >= 200 && res.status < 300) {
      await recordDeliveryAttempt(deps.pool, d.id, { status: 'succeeded', statusCode, error: null });
      return 'succeeded';
    }
    error = `Endpoint responded with HTTP ${res.status}`;
    if (!isTemporaryStatus(res.status)) {
      await recordDeliveryAttempt(deps.pool, d.id, { status: 'failed', statusCode, error });
      return 'failed';
    }
  } catch (err) {
    if (err instanceof PermanentWebhookError) {
      await recordDeliveryAttempt(deps.pool, d.id, { status: 'failed', statusCode: null, error: err.message });
      return 'failed';
    }
    error = (err as Error).message || 'Network error';
  }
  if (isLastAttempt) {
    await recordDeliveryAttempt(deps.pool, d.id, { status: 'failed', statusCode, error: `${error} (gave up after retries)` });
    return 'failed';
  }
  await recordDeliveryAttempt(deps.pool, d.id, { status: 'pending', statusCode, error, retryInMs: 10_000 * 2 ** d.attempts });
  throw new RetryableDeliveryError(error);
}
