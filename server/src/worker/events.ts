import type { Logger } from 'pino';
import type { Pool } from '../db/pool.js';
import { applyReceipt, insertInboundMessage, markFailedByWaId, type MessageRow } from '../repos/messages.js';
import { createDeliveries, markDeliveriesEnqueued } from '../repos/webhooks.js';
import type { IncomingMessage, ReceiptUpdate } from './sessionManager.js';

export type EnqueueWebhooks = (ids: string[]) => Promise<string[]>;

export const formatPeer = (peer: string) => (/^\d+$/.test(peer) ? `+${peer}` : peer);

export function statusEventData(row: MessageRow) {
  return {
    messageId: row.id,
    sessionId: row.sessionId,
    to: formatPeer(row.peer),
    status: row.status,
    error: row.error,
    timestamp: new Date().toISOString(),
  };
}

/** Turns WhatsApp events into SQL rows and webhook deliveries. */
export function createEventHandlers(deps: { pool: Pool; enqueueWebhooks: EnqueueWebhooks; logger: Logger }) {
  const dispatch = async (tenantId: string, type: 'message.received' | 'message.status', data: Record<string, unknown>) => {
    const ids = await createDeliveries(deps.pool, tenantId, type, data);
    if (!ids.length) return;
    const queued = await deps.enqueueWebhooks(ids);
    await markDeliveriesEnqueued(deps.pool, queued);
  };

  const emitStatus = async (row: MessageRow) => {
    if (row.direction !== 'out') return;
    await dispatch(row.tenantId, 'message.status', statusEventData(row));
  };

  const onIncoming = async (m: IncomingMessage) => {
    const row = await insertInboundMessage(deps.pool, {
      tenantId: m.tenantId,
      sessionId: m.sessionId,
      from: m.from,
      text: m.text,
      messageType: m.messageType,
      waMessageId: m.waMessageId,
    });
    if (!row) return; // duplicate
    await dispatch(m.tenantId, 'message.received', {
      messageId: row.id,
      sessionId: m.sessionId,
      from: formatPeer(m.from),
      pushName: m.pushName,
      type: m.messageType,
      text: m.text,
      waMessageId: m.waMessageId,
      timestamp: new Date(m.timestamp * 1000).toISOString(),
    });
  };

  const onReceipt = async (r: ReceiptUpdate) => {
    const row =
      r.status === 'failed'
        ? await markFailedByWaId(deps.pool, r.sessionId, r.waMessageId, `WhatsApp rejected the message${r.errorCode ? ` (error ${r.errorCode})` : ''}.`)
        : await applyReceipt(deps.pool, r.sessionId, r.waMessageId, r.status);
    if (row) await emitStatus(row);
  };

  return { onIncoming, onReceipt, emitStatus };
}
