import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initAuthCreds, BufferJSON } from 'baileys';
import type { Pool } from '../src/db/pool.js';
import { Encryptor, verifyWebhookSignature } from '../src/crypto.js';
import { AuthStore } from '../src/repos/authStore.js';
import { useSqlAuthState } from '../src/worker/sqlAuthState.js';
import { createTenantWithUser } from '../src/repos/users.js';
import { createSession, patchSession } from '../src/repos/waSessions.js';
import { createOutboundMessage, getMessageById, recoverInterruptedSends } from '../src/repos/messages.js';
import { createWebhook, getDelivery } from '../src/repos/webhooks.js';
import { createEventHandlers } from '../src/worker/events.js';
import { Pacer, processSend, SessionNotReadyError, type SendSocket } from '../src/worker/sendProcessor.js';
import { processDelivery, RetryableDeliveryError, HEADER } from '../src/webhooks/deliver.js';
import { WorkerLease } from '../src/worker/lease.js';
import { captureLogger, resetDatabase, testConfig, tryConnect } from './helpers.js';

const pool = (await tryConnect()) as Pool | null;

describe.skipIf(!pool)('worker (SQL Server integration)', () => {
  const cfg = testConfig();
  const enc = new Encryptor(cfg.encryptionKey);
  const { logger } = captureLogger('worker');
  let tenantId: string;
  let sessionId: string;
  let webhookSecret: string;

  const enqueued: string[] = [];
  const events = () => createEventHandlers({ pool: pool!, logger, enqueueWebhooks: async (ids) => (enqueued.push(...ids), ids) });

  function fakeSocket(behaviour: { exists?: boolean; sendError?: Error; lookupError?: Error } = {}) {
    const sent: { jid: string; text: string; messageId: string }[] = [];
    const sock: SendSocket = {
      user: { id: '8801711111111:5@s.whatsapp.net' },
      onWhatsApp: async (phone) => {
        if (behaviour.lookupError) throw behaviour.lookupError;
        return [{ jid: `${phone}@s.whatsapp.net`, exists: behaviour.exists ?? true }];
      },
      sendMessage: async (jid, content, opts) => {
        if (behaviour.sendError) throw behaviour.sendError;
        sent.push({ jid, text: content.text, messageId: opts.messageId });
        return {};
      },
    };
    return { sock, sent };
  }

  const deps = (sock: SendSocket | undefined) => ({
    pool: pool!,
    logger,
    pacer: new Pacer(0),
    getSocket: () => sock,
    emitStatus: events().emitStatus,
  });

  const newMessage = async (text = 'hello') =>
    (await createOutboundMessage(pool!, { tenantId, sessionId, to: '8801712345678', text, apiKeyId: null, idempotencyKey: null })).message;

  beforeAll(async () => {
    await resetDatabase(pool!);
    ({ tenantId } = await createTenantWithUser(pool!, { email: 'w@example.com', passwordHash: 'x', company: 'W' }));
    sessionId = (await createSession(pool!, tenantId, 'Main')).id;
    ({ secret: webhookSecret } = await createWebhook(pool!, enc, tenantId, 'https://hooks.example.com/w', ['message.received', 'message.status']));
  });

  beforeEach(async () => {
    await patchSession(pool!, sessionId, { status: 'connected', desiredState: 'running', phoneNumber: '8801711111111' });
    enqueued.length = 0;
  });

  afterAll(async () => {
    await pool?.close();
  });

  describe('credential storage', () => {
    it('persists Baileys creds and Signal keys encrypted in SQL and restores them', async () => {
      const store = new AuthStore(pool!, enc);
      const a = await useSqlAuthState(store, sessionId, () => undefined);
      expect(a.state.creds.registered).toBe(false);
      a.state.creds.registered = true;
      a.state.creds.me = { id: '8801711111111:5@s.whatsapp.net', name: 'Shop' };
      await a.saveCreds();
      const preKey = { public: Buffer.from('pub-key-material'), private: Buffer.from('PRIVATE-KEY-MATERIAL') };
      await a.state.keys.set({ 'pre-key': { '1': preKey, '2': preKey }, session: { 'peer.0': Buffer.from('session-bytes') } });
      await a.state.keys.set({ 'pre-key': { '2': null } }); // deletion
      await a.flush();

      // A fresh load (as after a container restart) sees the same state.
      const b = await useSqlAuthState(store, sessionId, () => undefined);
      expect(b.state.creds.registered).toBe(true);
      expect(b.state.creds.me?.id).toBe('8801711111111:5@s.whatsapp.net');
      expect(Buffer.from(b.state.creds.noiseKey.private).equals(Buffer.from(a.state.creds.noiseKey.private))).toBe(true);
      const keys = await b.state.keys.get('pre-key', ['1', '2']);
      expect(Buffer.from(keys['1'].private).toString()).toBe('PRIVATE-KEY-MATERIAL');
      expect(keys['2']).toBeUndefined();

      // Nothing readable at rest.
      const raw = await pool!.request().query(`SELECT value FROM dbo.wa_auth_store WHERE session_id = '${sessionId}'`);
      expect(raw.recordset.length).toBeGreaterThanOrEqual(3);
      for (const r of raw.recordset) {
        const blob = Buffer.from(r.value);
        for (const needle of ['PRIVATE-KEY-MATERIAL', 'noiseKey', 'registered', 'UFJJVkFURS1LRVktTUFURVJJQUw=']) {
          expect(blob.includes(Buffer.from(needle))).toBe(false);
        }
      }
      // Ciphertext is bound to its row: a different key cannot read it.
      const wrong = new AuthStore(pool!, new Encryptor(Buffer.alloc(32, 7)));
      await expect(wrong.read(sessionId, 'creds', ['creds'])).rejects.toThrow();
      await store.clear(sessionId);
      expect(await store.hasCreds(sessionId)).toBe(false);
      expect(JSON.stringify(initAuthCreds(), BufferJSON.replacer)).toBeTruthy();
    });
  });

  describe('send state machine', () => {
    it('sends a queued message once, recording the WhatsApp id first', async () => {
      const msg = await newMessage('Your code is 1234');
      const { sock, sent } = fakeSocket();
      expect(await processSend(deps(sock), msg.id, false)).toBe('sent');
      const row = (await getMessageById(pool!, msg.id))!;
      expect(row.status).toBe('sent');
      expect(row.waMessageId).toBe(sent[0].messageId);
      expect(sent).toEqual([{ jid: '8801712345678@s.whatsapp.net', text: 'Your code is 1234', messageId: row.waMessageId }]);

      // A duplicate job (relay + API both enqueued) never resends.
      expect(await processSend(deps(sock), msg.id, false)).toBe('skipped');
      expect(sent).toHaveLength(1);

      // A status webhook was recorded for the customer.
      expect(enqueued.length).toBe(1);
      const d = (await getDelivery(pool!, enqueued[0]))!;
      expect(d.eventType).toBe('message.status');
      expect(JSON.parse(d.payload).data).toMatchObject({ messageId: msg.id, status: 'sent', to: '+8801712345678' });
    });

    it('applies delivery and read receipts, only moving forward', async () => {
      const msg = await newMessage();
      const { sock } = fakeSocket();
      await processSend(deps(sock), msg.id, false);
      const wa = (await getMessageById(pool!, msg.id))!.waMessageId!;
      const h = events();
      await h.onReceipt({ sessionId, tenantId, waMessageId: wa, status: 'read' });
      await h.onReceipt({ sessionId, tenantId, waMessageId: wa, status: 'delivered' }); // late, ignored
      const row = (await getMessageById(pool!, msg.id))!;
      expect(row.status).toBe('read');
      expect(row.readAt).not.toBeNull();
    });

    it('fails when the recipient is not on WhatsApp, without sending', async () => {
      const msg = await newMessage();
      const { sock, sent } = fakeSocket({ exists: false });
      expect(await processSend(deps(sock), msg.id, false)).toBe('failed');
      expect((await getMessageById(pool!, msg.id))!.status).toBe('failed');
      expect(sent).toHaveLength(0);
    });

    it('waits (retries) while the number is reconnecting and fails on the last attempt', async () => {
      const msg = await newMessage();
      await patchSession(pool!, sessionId, { status: 'reconnecting' });
      await expect(processSend(deps(undefined), msg.id, false)).rejects.toBeInstanceOf(SessionNotReadyError);
      expect((await getMessageById(pool!, msg.id))!.status).toBe('queued');
      expect(await processSend(deps(undefined), msg.id, true)).toBe('failed');
    });

    it('fails immediately when the number was unlinked', async () => {
      const msg = await newMessage();
      await patchSession(pool!, sessionId, { status: 'logged_out', desiredState: 'stopped' });
      expect(await processSend(deps(fakeSocket().sock), msg.id, false)).toBe('failed');
    });

    it('marks a send interrupted by a disconnect as unknown and never resends it', async () => {
      const msg = await newMessage();
      const dropped = Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } });
      const { sock } = fakeSocket({ sendError: dropped });
      await processSend(deps(sock), msg.id, false);
      const row = (await getMessageById(pool!, msg.id))!;
      expect(row.status).toBe('unknown');
      expect(row.error).toMatch(/may or may not/);

      const healthy = fakeSocket();
      expect(await processSend(deps(healthy.sock), msg.id, false)).toBe('skipped');
      expect(healthy.sent).toHaveLength(0);

      // A late delivery receipt resolves the uncertainty.
      await events().onReceipt({ sessionId, tenantId, waMessageId: row.waMessageId!, status: 'delivered' });
      const resolved = (await getMessageById(pool!, msg.id))!;
      expect(resolved.status).toBe('delivered');
      expect(resolved.error).toBeNull();
    });

    it('after a crash, messages left in "sending" become unknown instead of being resent', async () => {
      const msg = await newMessage();
      await pool!.request().query(`UPDATE dbo.messages SET status = 'sending', wa_message_id = 'ABC123', sending_at = SYSUTCDATETIME() WHERE id = '${msg.id}'`);
      const recovered = await recoverInterruptedSends(pool!, 0);
      expect(recovered.map((r) => r.id)).toContain(msg.id);
      expect((await getMessageById(pool!, msg.id))!.status).toBe('unknown');
      const { sock, sent } = fakeSocket();
      expect(await processSend(deps(sock), msg.id, false)).toBe('skipped');
      expect(sent).toHaveLength(0);
    });

    it('retries the recipient lookup safely because nothing was sent yet', async () => {
      const msg = await newMessage();
      const { sock } = fakeSocket({ lookupError: new Error('Connection Closed') });
      await expect(processSend(deps(sock), msg.id, false)).rejects.toBeInstanceOf(SessionNotReadyError);
      expect((await getMessageById(pool!, msg.id))!.status).toBe('queued');
    });
  });

  describe('inbound messages and webhooks', () => {
    it('stores an inbound message once and creates a signed webhook delivery', async () => {
      const h = events();
      const inbound = { sessionId, tenantId, from: '8801799999999', text: 'Is my order ready?', messageType: 'text', waMessageId: 'IN-1', pushName: 'Rahim', timestamp: 1_700_000_000 };
      await h.onIncoming(inbound);
      await h.onIncoming(inbound); // WhatsApp may deliver twice
      const rows = await pool!.request().query(`SELECT COUNT(*) AS n FROM dbo.messages WHERE wa_message_id = 'IN-1' AND direction = 'in'`);
      expect(rows.recordset[0].n).toBe(1);
      expect(enqueued).toHaveLength(1);

      const captured: { url: string; body: string; headers: Record<string, string> }[] = [];
      const post = async (url: string, body: string, headers: Record<string, string>) => {
        captured.push({ url, body, headers });
        return { status: 200 };
      };
      expect(await processDelivery({ pool: pool!, enc, appName: 'Hopline', timeoutMs: 1000, post }, enqueued[0], false)).toBe('succeeded');
      const { body, headers, url } = captured[0];
      expect(url).toBe('https://hooks.example.com/w');
      expect(JSON.parse(body)).toMatchObject({ id: enqueued[0], type: 'message.received', data: { from: '+8801799999999', text: 'Is my order ready?' } });
      expect(headers[HEADER.id]).toBe(enqueued[0]);
      expect(
        verifyWebhookSignature({
          secret: webhookSecret,
          signatureHeader: headers[HEADER.signature],
          timestampHeader: headers[HEADER.timestamp],
          eventIdHeader: headers[HEADER.id],
          rawBody: body,
        }),
      ).toBe(true);
      expect(verifyWebhookSignature({ secret: 'whsec_wrong', signatureHeader: headers[HEADER.signature], timestampHeader: headers[HEADER.timestamp], eventIdHeader: headers[HEADER.id], rawBody: body })).toBe(false);
      // Delivered once; a replayed job is a no-op.
      expect(await processDelivery({ pool: pool!, enc, appName: 'Hopline', timeoutMs: 1000, post }, enqueued[0], false)).toBe('skipped');
      expect(captured).toHaveLength(1);
    });

    it('retries temporary failures, gives up after the last attempt, and does not retry permanent ones', async () => {
      const h = events();
      await h.onIncoming({ sessionId, tenantId, from: '8801700000001', text: 'a', messageType: 'text', waMessageId: 'IN-2', pushName: null, timestamp: 1 });
      await h.onIncoming({ sessionId, tenantId, from: '8801700000002', text: 'b', messageType: 'text', waMessageId: 'IN-3', pushName: null, timestamp: 1 });
      const [temp, perm] = enqueued;
      const d = (status: number) => ({ pool: pool!, enc, appName: 'Hopline', timeoutMs: 1000, post: async () => ({ status }) });

      await expect(processDelivery(d(503), temp, false)).rejects.toBeInstanceOf(RetryableDeliveryError);
      expect((await getDelivery(pool!, temp))!).toMatchObject({ status: 'pending', attempts: 1, lastStatusCode: 503 });
      await expect(processDelivery(d(429), temp, false)).rejects.toBeInstanceOf(RetryableDeliveryError);
      expect(await processDelivery(d(500), temp, true)).toBe('failed');
      expect((await getDelivery(pool!, temp))!).toMatchObject({ status: 'failed', attempts: 3 });

      expect(await processDelivery(d(404), perm, false)).toBe('failed');
      expect((await getDelivery(pool!, perm))!).toMatchObject({ status: 'failed', attempts: 1, lastStatusCode: 404 });
    });

    it('refuses to deliver to private addresses even if one was stored', async () => {
      const { webhook } = await createWebhook(pool!, enc, tenantId, 'https://10.0.0.8/internal', ['message.received']);
      await events().onIncoming({ sessionId, tenantId, from: '8801700000009', text: 'x', messageType: 'text', waMessageId: 'IN-9', pushName: null, timestamp: 1 });
      const ids = enqueued.slice(-2);
      for (const id of ids) {
        const del = (await getDelivery(pool!, id))!;
        if (del.webhookId !== webhook.id) continue;
        // Real safePost (no injected transport): blocked before any connection.
        expect(await processDelivery({ pool: pool!, enc, appName: 'Hopline', timeoutMs: 1000 }, id, false)).toBe('failed');
        expect((await getDelivery(pool!, id))!.lastError).toMatch(/private or internal/);
      }
    });
  });

  describe('worker lease', () => {
    it('allows only one worker to hold the lease', async () => {
      const one = new WorkerLease(pool!, 30);
      const two = new WorkerLease(pool!, 30);
      expect(await one.acquire()).toBe(true);
      expect(await two.acquire()).toBe(false);
      expect(await one.acquire()).toBe(true); // renew
      await one.release();
      expect(await two.acquire()).toBe(true);
      await two.release();
    });
  });

  it('uses unique ids', () => {
    expect(randomUUID()).not.toBe(randomUUID());
  });
});
