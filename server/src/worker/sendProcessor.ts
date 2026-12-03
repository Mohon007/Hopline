import { generateMessageIDV2 } from 'baileys';
import type { Logger } from 'pino';
import type { Pool } from '../db/pool.js';
import { claimForSending, getMessageById, markFailed, markSent, markUnknown, type MessageRow } from '../repos/messages.js';
import { getSessionById } from '../repos/waSessions.js';

/** The minimal socket surface the processor needs (lets tests use a fake). */
export type SendSocket = {
  user?: { id: string } | undefined;
  onWhatsApp: (...phones: string[]) => Promise<{ jid: string; exists: unknown }[] | undefined>;
  sendMessage: (jid: string, content: { text: string }, options: { messageId: string }) => Promise<unknown>;
};

export class SessionNotReadyError extends Error {}

const NOT_SENDABLE = new Set(['new', 'logged_out', 'failed', 'stopped', 'qr_timeout']);

/** Errors after which we cannot tell whether WhatsApp received the message. */
export function isConnectionError(err: unknown): boolean {
  const code = (err as { output?: { statusCode?: number } })?.output?.statusCode;
  if (code && [408, 428, 440, 500, 503, 515].includes(code)) return true;
  return /connection (closed|lost|terminated)|timed? ?out|socket|ECONNRESET|EPIPE/i.test(String((err as Error)?.message));
}

/** Spaces out sends per WhatsApp number to look less like a bot. */
export class Pacer {
  private readonly next = new Map<string, number>();
  constructor(private readonly minIntervalMs: number) {}
  async wait(key: string) {
    if (this.minIntervalMs <= 0) return;
    const now = Date.now();
    const at = Math.max(now, this.next.get(key) ?? 0);
    this.next.set(key, at + this.minIntervalMs);
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  }
}

export type SendDeps = {
  pool: Pool;
  getSocket: (sessionId: string) => SendSocket | undefined;
  pacer: Pacer;
  emitStatus: (row: MessageRow) => Promise<void>;
  logger: Logger;
};

/**
 * queued -> sending -> sent | failed | unknown.
 * - Messages are only sent from 'queued', and the claim is atomic, so a duplicate job is a no-op.
 * - Throws SessionNotReadyError while the number is reconnecting; BullMQ retries with backoff.
 * - If the connection fails *during* the send, the message becomes 'unknown' and is not resent.
 */
export async function processSend(deps: SendDeps, messageId: string, isLastAttempt: boolean): Promise<string> {
  const msg = await getMessageById(deps.pool, messageId);
  if (!msg || msg.direction !== 'out' || msg.status !== 'queued') return 'skipped';

  const fail = async (reason: string) => {
    if (await markFailed(deps.pool, msg.id, reason, ['queued'])) await emit(deps, msg.id);
    return 'failed';
  };

  const session = await getSessionById(deps.pool, msg.sessionId);
  if (!session || session.deletedAt || session.desiredState !== 'running' || NOT_SENDABLE.has(session.status)) {
    return fail('The WhatsApp number for this session is not connected.');
  }
  const sock = deps.getSocket(msg.sessionId);
  if (!sock) {
    if (isLastAttempt) return fail('The WhatsApp number did not reconnect in time.');
    throw new SessionNotReadyError('session not connected yet');
  }

  await deps.pacer.wait(msg.sessionId);

  let targetJid: string;
  try {
    const found = await sock.onWhatsApp(msg.peer);
    const hit = found?.[0];
    if (!hit?.exists) return fail('The recipient number is not on WhatsApp.');
    targetJid = hit.jid;
  } catch (err) {
    // Nothing has been sent yet, so retrying is safe.
    if (isLastAttempt) return fail('Could not reach WhatsApp to check the recipient.');
    throw new SessionNotReadyError(`recipient lookup failed: ${(err as Error).message}`);
  }

  const waMessageId = generateMessageIDV2(sock.user?.id);
  if (!(await claimForSending(deps.pool, msg.id, waMessageId))) return 'skipped';

  try {
    await sock.sendMessage(targetJid, { text: msg.body ?? '' }, { messageId: waMessageId });
  } catch (err) {
    if (isConnectionError(err)) {
      await markUnknown(
        deps.pool,
        msg.id,
        'The connection dropped while sending. The message may or may not have been delivered; it was not resent automatically.',
      );
      deps.logger.warn({ messageId: msg.id }, 'send outcome unknown after connection error');
    } else {
      await markFailed(deps.pool, msg.id, `Send failed: ${String((err as Error)?.message ?? err).slice(0, 200)}`, ['sending']);
      deps.logger.warn({ messageId: msg.id, errMessage: (err as Error)?.message }, 'send failed');
    }
    await emit(deps, msg.id);
    return 'error';
  }
  if (await markSent(deps.pool, msg.id)) await emit(deps, msg.id);
  return 'sent';
}

async function emit(deps: SendDeps, id: string) {
  const row = await getMessageById(deps.pool, id);
  if (row) await deps.emitStatus(row).catch((err) => deps.logger.error({ errMessage: (err as Error).message }, 'emit status failed'));
}
