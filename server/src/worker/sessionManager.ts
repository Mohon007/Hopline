import {
  makeWASocket,
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  getContentType,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isJidStatusBroadcast,
  isLidUser,
  jidDecode,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  WAMessageStatus,
  type WASocket,
  type WAMessage,
  type ConnectionState,
} from 'baileys';
import type { Logger } from 'pino';
import type { Pool } from '../db/pool.js';
import type { AuthStore } from '../repos/authStore.js';
import { createBaileysLogger } from '../logger.js';
import { useSqlAuthState, type SqlAuthState } from './sqlAuthState.js';
import { findOtherActiveSessionByPhone, getSessionById, listSessionsNeedingWorker, patchSession } from '../repos/waSessions.js';
import { getOutboundTextByWaId } from '../repos/messages.js';

export type IncomingMessage = {
  sessionId: string;
  tenantId: string;
  from: string; // E.164 digits without "+", or a "@lid" JID when WhatsApp hides the number
  text: string | null;
  messageType: string;
  waMessageId: string;
  pushName: string | null;
  timestamp: number;
};

export type ReceiptUpdate = {
  sessionId: string;
  tenantId: string;
  waMessageId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  errorCode?: string;
};

export type SessionManagerDeps = {
  pool: Pool;
  authStore: AuthStore;
  logger: Logger;
  appName: string;
  /** Lease check: never open a connection unless this worker owns the lease. */
  canConnect: () => boolean;
  onIncoming: (m: IncomingMessage) => Promise<void>;
  onReceipt: (r: ReceiptUpdate) => Promise<void>;
};

type Runtime = {
  sessionId: string;
  tenantId: string;
  sock: WASocket;
  auth: SqlAuthState;
  open: boolean;
  closing: 'stop' | 'logout' | null;
  qrCount: number;
};

const MAX_BACKOFF_MS = 5 * 60_000;

const statusCodeOf = (err: unknown): number | undefined =>
  (err as { output?: { statusCode?: number } })?.output?.statusCode;

export class SessionManager {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly retries = new Map<string, { attempt: number; timer?: NodeJS.Timeout }>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private version: [number, number, number] | undefined;
  private shuttingDown = false;

  constructor(private readonly d: SessionManagerDeps) {}

  async init() {
    try {
      const v = await fetchLatestBaileysVersion({ signal: AbortSignal.timeout(5000) });
      if (!v.error) this.version = v.version as [number, number, number];
    } catch {
      /* fall back to the version bundled with Baileys */
    }
  }

  /** Socket for sending, only while the connection is open. */
  getOpenSocket(sessionId: string): WASocket | undefined {
    const rt = this.runtimes.get(sessionId);
    return rt?.open ? rt.sock : undefined;
  }

  isRunning(sessionId: string) {
    return this.runtimes.has(sessionId);
  }

  runningCount() {
    return this.runtimes.size;
  }

  /** Serializes start/stop/reconcile per session so a session never gets two sockets. */
  private withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.catch(() => undefined);
    this.locks.set(sessionId, tail);
    void tail.then(() => {
      if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId);
    });
    return next;
  }

  /** Brings one session in line with what the customer asked for (desired_state / pending_action). */
  reconcile(sessionId: string) {
    return this.withLock(sessionId, () => this.reconcileLocked(sessionId));
  }

  async reconcileAll() {
    const rows = await listSessionsNeedingWorker(this.d.pool);
    const wanted = new Set(rows.map((r) => r.id));
    for (const id of this.runtimes.keys()) if (!wanted.has(id)) wanted.add(id); // running but no longer wanted
    for (const id of wanted) {
      await this.reconcile(id).catch((err) => this.d.logger.error({ sessionId: id, err: (err as Error).message }, 'reconcile failed'));
    }
  }

  private async reconcileLocked(sessionId: string) {
    const row = await getSessionById(this.d.pool, sessionId);
    const running = this.runtimes.has(sessionId);
    if (!row) {
      if (running) await this.stopLocked(sessionId, false);
      return;
    }
    if (row.pendingAction === 'logout') {
      await this.stopLocked(sessionId, true);
      await this.d.authStore.clear(sessionId);
      await patchSession(this.d.pool, sessionId, {
        pendingAction: null,
        desiredState: 'stopped',
        status: row.deletedAt ? 'stopped' : 'logged_out',
        qrCode: null,
        qrExpiresAt: null,
        connectedAt: null,
        lastError: row.deletedAt ? null : 'Disconnected. Scan the QR code to connect again.',
      });
      this.d.logger.info({ sessionId }, 'session logged out on request');
      return;
    }
    if (row.deletedAt || row.desiredState === 'stopped') {
      if (running) await this.stopLocked(sessionId, false);
      return;
    }
    if (!running && !this.retries.get(sessionId)?.timer) await this.startLocked(sessionId);
  }

  private async startLocked(sessionId: string) {
    if (this.shuttingDown || this.runtimes.has(sessionId) || !this.d.canConnect()) return;
    const row = await getSessionById(this.d.pool, sessionId);
    if (!row || row.deletedAt || row.desiredState !== 'running' || row.pendingAction) return;

    const log = this.d.logger.child({ sessionId });
    const auth = await useSqlAuthState(this.d.authStore, sessionId, (err) =>
      log.error({ errMessage: (err as Error).message }, 'failed to persist WhatsApp credentials'),
    );
    const baileysLogger = createBaileysLogger(this.d.logger, sessionId);

    const sock = makeWASocket({
      version: this.version,
      auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, baileysLogger) },
      logger: baileysLogger,
      browser: Browsers.ubuntu(this.d.appName),
      markOnlineOnConnect: false,
      // Keep Baileys' default history sync (everything except FULL): it carries the LID <-> phone
      // mappings Baileys needs. History arrives as 'append' upserts, which we do not store or forward.
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 20_000,
      getMessage: async (key) => {
        if (!key.id) return undefined;
        const text = await getOutboundTextByWaId(this.d.pool, sessionId, key.id);
        return text ? { conversation: text } : undefined;
      },
    });

    const rt: Runtime = { sessionId, tenantId: row.tenantId, sock, auth, open: false, closing: null, qrCount: 0 };
    this.runtimes.set(sessionId, rt);
    await patchSession(this.d.pool, sessionId, {
      status: row.status === 'qr' || row.status === 'reconnecting' ? row.status : 'connecting',
    });
    log.info({ registered: !!auth.state.creds.registered }, 'starting WhatsApp connection');

    sock.ev.on('creds.update', () => {
      auth.saveCreds().catch(() => undefined);
    });
    sock.ev.on('connection.update', (u) => {
      this.onConnectionUpdate(rt, u).catch((err) => log.error({ errMessage: (err as Error).message }, 'connection update handler failed'));
    });
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const m of messages) {
        this.handleIncoming(rt, m).catch((err) => log.error({ errMessage: (err as Error).message }, 'incoming message handler failed'));
      }
    });
    sock.ev.on('messages.update', (updates) => {
      for (const { key, update } of updates) {
        if (!key.fromMe || !key.id || update.status === undefined || update.status === null) continue;
        const status = mapStatus(update.status);
        if (!status) continue;
        const errorCode = status === 'failed' ? String(update.messageStubParameters?.[0] ?? '') : undefined;
        this.d
          .onReceipt({ sessionId, tenantId: rt.tenantId, waMessageId: key.id, status, errorCode })
          .catch((err) => log.error({ errMessage: (err as Error).message }, 'receipt handler failed'));
      }
    });
  }

  private async onConnectionUpdate(rt: Runtime, u: Partial<ConnectionState>) {
    const { sessionId } = rt;
    const log = this.d.logger.child({ sessionId });
    if (this.runtimes.get(sessionId) !== rt) return; // stale socket

    if (u.qr) {
      rt.qrCount++;
      // Baileys shows the first QR for 60s and later ones for 20s.
      const ttl = rt.qrCount === 1 ? 60_000 : 20_000;
      await patchSession(this.d.pool, sessionId, { status: 'qr', qrCode: u.qr, qrExpiresAt: new Date(Date.now() + ttl), lastError: null });
      log.info({ qrCount: rt.qrCount }, 'QR code ready');
    }

    if (u.connection === 'open') {
      rt.open = true;
      this.retries.delete(sessionId);
      const me = rt.sock.user;
      const phone = me?.id ? jidDecode(me.id)?.user ?? null : null;
      if (phone) {
        const other = await findOtherActiveSessionByPhone(this.d.pool, sessionId, phone);
        if (other) {
          log.warn({ otherSessionId: other }, 'number already connected in another session; unlinking this one');
          await this.withLock(sessionId, () => this.stopLocked(sessionId, true));
          await this.d.authStore.clear(sessionId);
          await patchSession(this.d.pool, sessionId, {
            status: 'failed',
            desiredState: 'stopped',
            qrCode: null,
            qrExpiresAt: null,
            lastError: 'This WhatsApp number is already connected in another session.',
          });
          return;
        }
      }
      await patchSession(this.d.pool, sessionId, {
        status: 'connected',
        qrCode: null,
        qrExpiresAt: null,
        lastError: null,
        phoneNumber: phone,
        waJid: me?.id ? jidNormalizedUser(me.id) : null,
        displayName: me?.name ?? me?.notify ?? null,
        connectedAt: new Date(),
      });
      log.info('WhatsApp connected');
      return;
    }

    if (u.connection === 'close') {
      rt.open = false;
      if (this.runtimes.get(sessionId) === rt) this.runtimes.delete(sessionId);
      await rt.auth.flush();
      if (rt.closing || this.shuttingDown) return; // intentional stop/logout

      const code = statusCodeOf(u.lastDisconnect?.error);
      const registered = !!rt.auth.state.creds.registered;
      log.info({ code, registered }, 'WhatsApp connection closed');

      if (code === DisconnectReason.loggedOut || code === DisconnectReason.badSession || code === DisconnectReason.multideviceMismatch) {
        await this.d.authStore.clear(sessionId);
        await patchSession(this.d.pool, sessionId, {
          status: 'logged_out',
          desiredState: 'stopped',
          qrCode: null,
          qrExpiresAt: null,
          connectedAt: null,
          lastError: 'The device was unlinked from WhatsApp. Scan the QR code again.',
        });
        return;
      }
      if (code === DisconnectReason.connectionReplaced) {
        await patchSession(this.d.pool, sessionId, {
          status: 'failed',
          desiredState: 'stopped',
          lastError: 'Another connection took over this session. Stopped to avoid two connections; click Reconnect.',
        });
        return;
      }
      if (code === DisconnectReason.forbidden) {
        await patchSession(this.d.pool, sessionId, {
          status: 'failed',
          desiredState: 'stopped',
          lastError: 'WhatsApp refused the connection (the account may be restricted).',
        });
        return;
      }
      if (code === DisconnectReason.restartRequired) {
        // Normal right after a QR scan: reconnect immediately with the new credentials.
        await patchSession(this.d.pool, sessionId, { status: 'connecting', qrCode: null, qrExpiresAt: null });
        await this.reconnectSoon(sessionId, 0);
        return;
      }
      if (!registered) {
        // Not paired yet and the QR codes ran out (or the pairing connection dropped).
        await patchSession(this.d.pool, sessionId, {
          status: 'qr_timeout',
          desiredState: 'stopped',
          qrCode: null,
          qrExpiresAt: null,
          lastError: 'The QR code expired before it was scanned.',
        });
        return;
      }
      const attempt = (this.retries.get(sessionId)?.attempt ?? 0) + 1;
      const wait = Math.min(MAX_BACKOFF_MS, 2000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 1000);
      await patchSession(this.d.pool, sessionId, {
        status: 'reconnecting',
        lastError: `Connection lost${code ? ` (code ${code})` : ''}. Retrying in ${Math.round(wait / 1000)}s.`,
      });
      await this.reconnectSoon(sessionId, wait, attempt);
    }
  }

  private async reconnectSoon(sessionId: string, waitMs: number, attempt = 0) {
    const prev = this.retries.get(sessionId);
    if (prev?.timer) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      const entry = this.retries.get(sessionId);
      if (entry) entry.timer = undefined;
      this.reconcile(sessionId).catch((err) =>
        this.d.logger.error({ sessionId, errMessage: (err as Error).message }, 'reconnect failed'),
      );
    }, waitMs);
    timer.unref();
    this.retries.set(sessionId, { attempt, timer });
  }

  private async stopLocked(sessionId: string, logout: boolean) {
    const retry = this.retries.get(sessionId);
    if (retry?.timer) clearTimeout(retry.timer);
    this.retries.delete(sessionId);
    const rt = this.runtimes.get(sessionId);
    if (!rt) return;
    rt.closing = logout ? 'logout' : 'stop';
    this.runtimes.delete(sessionId);
    try {
      if (logout && rt.open) await rt.sock.logout();
      else await rt.sock.end(undefined);
    } catch {
      try {
        await rt.sock.end(undefined);
      } catch {
        /* already closed */
      }
    }
    rt.open = false;
    await rt.auth.flush();
  }

  private async handleIncoming(rt: Runtime, m: WAMessage) {
    const jid = m.key.remoteJid;
    if (m.key.fromMe || !jid || !m.key.id || !m.message) return;
    if (isJidGroup(jid) || isJidStatusBroadcast(jid) || isJidBroadcast(jid) || isJidNewsletter(jid)) return; // MVP: direct chats only
    const content = normalizeMessageContent(m.message);
    const type = getContentType(content);
    if (!type || type === 'protocolMessage' || type === 'senderKeyDistributionMessage' || type === 'reactionMessage') return;
    const pnJid = isLidUser(jid) ? m.key.remoteJidAlt : jid;
    const from = pnJid ? jidDecode(pnJid)?.user ?? pnJid : jid;
    const text =
      content?.conversation ??
      content?.extendedTextMessage?.text ??
      content?.imageMessage?.caption ??
      content?.videoMessage?.caption ??
      content?.documentMessage?.caption ??
      null;
    await this.d.onIncoming({
      sessionId: rt.sessionId,
      tenantId: rt.tenantId,
      from,
      text,
      messageType: type === 'conversation' || type === 'extendedTextMessage' ? 'text' : type.replace(/Message$/, ''),
      waMessageId: m.key.id,
      pushName: m.pushName ?? null,
      timestamp: Number(m.messageTimestamp ?? Math.floor(Date.now() / 1000)),
    });
  }

  /** Closes every socket without logging out (credentials stay valid for the next start). */
  async shutdown() {
    this.shuttingDown = true;
    for (const r of this.retries.values()) if (r.timer) clearTimeout(r.timer);
    await Promise.all([...this.runtimes.keys()].map((id) => this.withLock(id, () => this.stopLocked(id, false))));
  }

  /** Emergency stop when the lease is lost: drop every connection immediately. */
  async dropAll() {
    await this.shutdown();
    this.shuttingDown = false;
  }
}

function mapStatus(s: number): ReceiptUpdate['status'] | null {
  switch (s) {
    case WAMessageStatus.ERROR:
      return 'failed';
    case WAMessageStatus.SERVER_ACK:
      return 'sent';
    case WAMessageStatus.DELIVERY_ACK:
      return 'delivered';
    case WAMessageStatus.READ:
    case WAMessageStatus.PLAYED:
      return 'read';
    default:
      return null;
  }
}
