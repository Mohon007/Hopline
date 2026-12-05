import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, CSRF_HEADER, SESSION_COOKIE } from '../src/api/app.js';
import { Encryptor, hashPassword } from '../src/crypto.js';
import { createRedis, Producer } from '../src/queue.js';
import { ensureAdminUser } from '../src/repos/users.js';
import { patchSession } from '../src/repos/waSessions.js';
import { resolveAllowed, validateWebhookUrl } from '../src/webhooks/safeHttp.js';
import { captureLogger, resetDatabase, testConfig, tryConnect } from './helpers.js';
import type { Pool } from '../src/db/pool.js';

const pool = (await tryConnect()) as Pool | null;

describe.skipIf(!pool)('API (SQL Server integration)', () => {
  const cfg = testConfig({ API_RATE_LIMIT_PER_MINUTE: '1000' });
  const { logger, lines } = captureLogger('api');
  // Producer pointed at an unreachable Redis: proves messages are still accepted durably.
  const deadRedis = createRedis('redis://127.0.0.1:1', 'producer');
  const producer = new Producer(deadRedis, 'test', 3);
  let app: FastifyInstance;

  // Fake DNS so registration checks run without network access.
  const fakeDns = async (h: string) =>
    h === 'hooks.example.com' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '10.0.0.7', family: 4 }];

  const A = { cookie: '', key: '', sessionId: '', password: 'pw-tenant-a-123', email: 'owner@a.example' };
  const B = { cookie: '', key: '', sessionId: '', password: 'pw-tenant-b-123', email: 'owner@b.example' };

  const dash = (who: { cookie: string }, method: string, url: string, payload?: unknown) =>
    app.inject({ method: method as 'GET', url, payload: payload as object, headers: { cookie: who.cookie, [CSRF_HEADER]: '1' } });
  const v1 = (key: string, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: method as 'GET', url, payload: payload as object, headers: { authorization: `Bearer ${key}`, ...headers } });

  async function signup(who: typeof A) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { [CSRF_HEADER]: '1' },
      payload: { email: who.email, password: who.password },
    });
    expect(res.statusCode).toBe(201);
    const c = res.cookies.find((x) => x.name === SESSION_COOKIE)!;
    expect(c.httpOnly).toBe(true);
    who.cookie = `${SESSION_COOKIE}=${c.value}`;
  }

  async function connectedSession(who: typeof A, phone: string) {
    const res = await dash(who, 'POST', '/api/wa-sessions', { name: 'Main' });
    expect(res.statusCode).toBe(201);
    who.sessionId = res.json().id;
    // Simulate a paired number (pairing itself needs a real phone).
    await patchSession(pool!, who.sessionId, { status: 'connected', desiredState: 'running', phoneNumber: phone });
  }

  async function apiKey(who: typeof A) {
    const res = await dash(who, 'POST', '/api/api-keys', { name: 'backend' });
    expect(res.statusCode).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    who.key = res.json().key;
  }

  beforeAll(async () => {
    await resetDatabase(pool!);
    app = await buildApp({
      config: cfg,
      pool: pool!,
      enc: new Encryptor(cfg.encryptionKey),
      logger,
      producer,
      redis: null,
      staticDir: null,
      checkWebhookUrl: async (url) => {
        const u = validateWebhookUrl(url);
        await resolveAllowed(u.hostname, { resolve: fakeDns });
      },
    });
    await signup(A);
    await signup(B);
    await connectedSession(A, '8801711111111');
    await connectedSession(B, '8801722222222');
    await apiKey(A);
    await apiKey(B);
  });

  afterAll(async () => {
    await app?.close();
    await producer.close();
    deadRedis.disconnect();
    await pool?.close();
  });

  it('requires the CSRF header on dashboard mutations and a login for reads', async () => {
    const noCsrf = await app.inject({ method: 'POST', url: '/api/wa-sessions', headers: { cookie: A.cookie }, payload: { name: 'x' } });
    expect(noCsrf.statusCode).toBe(403);
    const anon = await app.inject({ method: 'GET', url: '/api/wa-sessions' });
    expect(anon.statusCode).toBe(401);
  });

  it('rejects duplicate sign-up and wrong passwords', async () => {
    const dup = await app.inject({ method: 'POST', url: '/api/auth/signup', headers: { [CSRF_HEADER]: '1' }, payload: { email: A.email, password: 'another-password' } });
    expect(dup.statusCode).toBe(409);
    const bad = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { [CSRF_HEADER]: '1' }, payload: { email: A.email, password: 'wrong-password' } });
    expect(bad.statusCode).toBe(401);
    const good = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { [CSRF_HEADER]: '1' }, payload: { email: A.email, password: A.password, rememberMe: true } });
    expect(good.statusCode).toBe(200);
    expect(good.cookies.find((x) => x.name === SESSION_COOKIE)?.maxAge).toBe(cfg.rememberSessionTtlHours * 3600);

    const sessionOnly = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { [CSRF_HEADER]: '1' }, payload: { email: A.email, password: A.password, rememberMe: false } });
    expect(sessionOnly.statusCode).toBe(200);
    expect(sessionOnly.cookies.find((x) => x.name === SESSION_COOKIE)?.maxAge).toBeUndefined();
  });

  it('accepts a message with 202 and a message id even while Redis is down', async () => {
    const res = await v1(A.key, 'POST', '/v1/messages', { sessionId: A.sessionId, to: '+8801712345678', text: 'Your code is 4821' });
    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.status).toBe('queued');
    expect(body.to).toBe('+8801712345678');
    const row = await pool!.request().query(`SELECT status, enqueued_at FROM dbo.messages WHERE id = '${body.id}'`);
    expect(row.recordset[0].status).toBe('queued');
    expect(row.recordset[0].enqueued_at).toBeNull(); // the worker's relay will enqueue it

    const status = await v1(A.key, 'GET', `/v1/messages/${body.id}`);
    expect(status.statusCode).toBe(200);
    expect(status.json().status).toBe('queued');
  });

  it('validates numbers, text and session state', async () => {
    const local = await v1(A.key, 'POST', '/v1/messages', { sessionId: A.sessionId, to: '01712345678', text: 'x' });
    expect(local.statusCode).toBe(400);
    expect(local.json().error.code).toBe('invalid_number');
    const junk = await v1(A.key, 'POST', '/v1/messages', { sessionId: A.sessionId, to: 'hello', text: 'x' });
    expect(junk.json().error.code).toBe('invalid_number');
    const empty = await v1(A.key, 'POST', '/v1/messages', { sessionId: A.sessionId, to: '+8801712345678', text: '' });
    expect(empty.statusCode).toBe(400);
    const notUuid = await v1(A.key, 'POST', '/v1/messages', { sessionId: 'abc', to: '+8801712345678', text: 'x' });
    expect(notUuid.statusCode).toBe(400);

    const fresh = await dash(A, 'POST', '/api/wa-sessions', { name: 'Unpaired' });
    const unpaired = await v1(A.key, 'POST', '/v1/messages', { sessionId: fresh.json().id, to: '+8801712345678', text: 'x' });
    expect(unpaired.statusCode).toBe(409);
    expect(unpaired.json().error.code).toBe('session_not_connected');
  });

  it('isolates tenants across the API and the dashboard', async () => {
    const sent = await v1(A.key, 'POST', '/v1/messages', { sessionId: A.sessionId, to: '+8801712345678', text: 'private to A' });
    const msgId = sent.json().id;

    // B's API key cannot use A's session or read A's message.
    const cross = await v1(B.key, 'POST', '/v1/messages', { sessionId: A.sessionId, to: '+8801712345678', text: 'hijack' });
    expect(cross.statusCode).toBe(404);
    expect((await v1(B.key, 'GET', `/v1/messages/${msgId}`)).statusCode).toBe(404);
    const bSessions = (await v1(B.key, 'GET', '/v1/sessions')).json().data;
    expect(bSessions.map((s: { id: string }) => s.id)).toEqual([B.sessionId]);

    // B's dashboard cannot see or act on A's resources.
    expect((await dash(B, 'GET', `/api/wa-sessions/${A.sessionId}`)).statusCode).toBe(404);
    expect((await dash(B, 'POST', `/api/wa-sessions/${A.sessionId}/connect`)).statusCode).toBe(404);
    expect((await dash(B, 'POST', `/api/wa-sessions/${A.sessionId}/disconnect`)).statusCode).toBe(404);
    expect((await dash(B, 'DELETE', `/api/wa-sessions/${A.sessionId}`)).statusCode).toBe(404);
    expect((await dash(B, 'GET', `/api/messages/${msgId}`)).statusCode).toBe(404);
    const bMessages = (await dash(B, 'GET', '/api/messages')).json().data;
    expect(bMessages.find((m: { id: string }) => m.id === msgId)).toBeUndefined();
    const aKeys = (await dash(A, 'GET', '/api/api-keys')).json().data;
    expect((await dash(B, 'POST', `/api/api-keys/${aKeys[0].id}/revoke`)).statusCode).toBe(404);
    const bKeys = (await dash(B, 'GET', '/api/api-keys')).json().data;
    expect(bKeys.map((k: { id: string }) => k.id)).not.toContain(aKeys[0].id);

    const hook = await dash(A, 'POST', '/api/webhooks', { url: 'https://hooks.example.com/a', events: ['message.received'] });
    expect(hook.statusCode).toBe(201);
    const hookId = hook.json().id;
    expect((await dash(B, 'PATCH', `/api/webhooks/${hookId}`, { enabled: false })).statusCode).toBe(404);
    expect((await dash(B, 'POST', `/api/webhooks/${hookId}/rotate-secret`)).statusCode).toBe(404);
    expect((await dash(B, 'POST', `/api/webhooks/${hookId}/test`)).statusCode).toBe(404);
    expect((await dash(B, 'GET', `/api/webhooks/${hookId}/deliveries`)).statusCode).toBe(404);
    expect((await dash(B, 'DELETE', `/api/webhooks/${hookId}`)).statusCode).toBe(404);
    expect((await dash(B, 'GET', '/api/webhooks')).json().data).toEqual([]);
    expect((await dash(A, 'GET', '/api/webhooks')).json().data).toHaveLength(1);
  });

  it('rejects revoked and unknown API keys', async () => {
    const created = await dash(A, 'POST', '/api/api-keys', { name: 'temp' });
    const { id, key } = created.json();
    expect((await v1(key, 'GET', '/v1/sessions')).statusCode).toBe(200);
    expect((await dash(A, 'POST', `/api/api-keys/${id}/revoke`)).statusCode).toBe(200);
    const after = await v1(key, 'POST', '/v1/messages', { sessionId: A.sessionId, to: '+8801712345678', text: 'x' });
    expect(after.statusCode).toBe(401);
    expect((await v1('hl_live_doesnotexist', 'GET', '/v1/sessions')).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/sessions' })).statusCode).toBe(401);
    // Listing never returns the key itself.
    const list = (await dash(A, 'GET', '/api/api-keys')).json().data;
    expect(JSON.stringify(list)).not.toContain(key);
  });

  it('makes retries idempotent per customer', async () => {
    const payload = { sessionId: A.sessionId, to: '+8801712345678', text: 'Order #1 shipped' };
    const first = await v1(A.key, 'POST', '/v1/messages', payload, { 'idempotency-key': 'order-1-shipped' });
    const second = await v1(A.key, 'POST', '/v1/messages', payload, { 'idempotency-key': 'order-1-shipped' });
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect(second.json().id).toBe(first.json().id);
    expect(second.headers['idempotent-replayed']).toBe('true');

    // Equivalent number formatting is the same request.
    const reformatted = await v1(A.key, 'POST', '/v1/messages', { ...payload, to: '880 1712-345678' }, { 'idempotency-key': 'order-1-shipped' });
    expect(reformatted.json().id).toBe(first.json().id);

    const conflict = await v1(A.key, 'POST', '/v1/messages', { ...payload, text: 'different' }, { 'idempotency-key': 'order-1-shipped' });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('idempotency_key_reused');

    // Same key from another customer is independent.
    const other = await v1(B.key, 'POST', '/v1/messages', { ...payload, sessionId: B.sessionId }, { 'idempotency-key': 'order-1-shipped' });
    expect(other.statusCode).toBe(202);
    expect(other.json().id).not.toBe(first.json().id);

    const count = await pool!.request().query(`SELECT COUNT(*) AS n FROM dbo.messages WHERE idempotency_key = 'order-1-shipped'`);
    expect(count.recordset[0].n).toBe(2);
  });

  it('blocks private and internal webhook URLs at registration', async () => {
    for (const url of ['http://hooks.example.com/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://internal.example.com/x', 'https://[::1]/x']) {
      const res = await dash(A, 'POST', '/api/webhooks', { url });
      expect(res.statusCode, url).toBe(400);
    }
  });

  it('shows webhook secrets once and stores them encrypted', async () => {
    const res = await dash(A, 'POST', '/api/webhooks', { url: 'https://hooks.example.com/b' });
    const { id, secret } = res.json();
    expect(secret).toMatch(/^whsec_/);
    const list = (await dash(A, 'GET', '/api/webhooks')).json();
    expect(JSON.stringify(list)).not.toContain(secret);
    const raw = await pool!.request().query(`SELECT secret_enc FROM dbo.webhooks WHERE id = '${id}'`);
    expect(Buffer.from(raw.recordset[0].secret_enc).includes(Buffer.from(secret))).toBe(false);
  });

  it('rate-limits sends per customer', async () => {
    const limited = await buildApp({
      config: testConfig({ API_RATE_LIMIT_PER_MINUTE: '3' }),
      pool: pool!,
      enc: new Encryptor(cfg.encryptionKey),
      logger,
      producer: null,
      redis: null,
      staticDir: null,
    });
    try {
      const codes = [];
      for (let i = 0; i < 4; i++) {
        const r = await limited.inject({
          method: 'POST',
          url: '/v1/messages',
          headers: { authorization: `Bearer ${A.key}` },
          payload: { sessionId: A.sessionId, to: '+8801712345678', text: `n${i}` },
        });
        codes.push(r.statusCode);
        if (r.statusCode === 429) expect(r.headers['retry-after']).toBeDefined();
      }
      expect(codes).toEqual([202, 202, 202, 429]);
    } finally {
      await limited.close();
    }
  });

  it('lets a signed-in user send a test message from their connected number', async () => {
    const res = await dash(A, 'POST', `/api/wa-sessions/${A.sessionId}/test-message`, {
      to: '+8801712345678',
      text: 'Dashboard test hello',
    });
    expect(res.statusCode).toBe(202);
    expect(res.json().status).toBe('queued');
    expect(res.json().to).toBe('+8801712345678');

    // Cross-tenant access must return 404
    const cross = await dash(B, 'POST', `/api/wa-sessions/${A.sessionId}/test-message`, {
      to: '+8801712345678',
      text: 'should fail',
    });
    expect(cross.statusCode).toBe(404);
  });

  it('enforces admin access, seeds admin user, and supports user management', async () => {
    // Non-admin is blocked from admin endpoints
    expect((await dash(A, 'GET', '/api/admin/overview')).statusCode).toBe(403);
    expect((await dash(A, 'GET', '/api/admin/users')).statusCode).toBe(403);
    expect((await dash(A, 'GET', '/api/auth/me')).json().role).toBe('user');

    // Seed an admin user
    const adminPassword = 'Admin-Test-Pass1!';
    const action1 = await ensureAdminUser(pool!, {
      email: 'admin@hopline.example',
      passwordHash: await hashPassword(adminPassword),
      company: 'Hopline Admin',
    });
    expect(action1).toBe('created');
    const action2 = await ensureAdminUser(pool!, {
      email: 'admin@hopline.example',
      passwordHash: await hashPassword(adminPassword),
      company: 'Hopline Admin',
    });
    expect(action2).toBe('unchanged');

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { [CSRF_HEADER]: '1' },
      payload: { email: 'admin@hopline.example', password: adminPassword },
    });
    expect(loginRes.statusCode).toBe(200);
    const adminCookie = `${SESSION_COOKIE}=${loginRes.cookies.find((x) => x.name === SESSION_COOKIE)!.value}`;
    const admin = { cookie: adminCookie };

    const meRes = await dash(admin, 'GET', '/api/auth/me');
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().role).toBe('admin');

    const overview = (await dash(admin, 'GET', '/api/admin/overview')).json();
    expect(overview.users).toBeGreaterThanOrEqual(3);
    expect(overview.admins).toBe(1);
    expect(overview.sessionsConnected).toBeGreaterThanOrEqual(2);

    // Admin creates a new user, then disables them
    const created = await dash(admin, 'POST', '/api/admin/users', {
      email: 'managed@example.com',
      password: 'ManagedUser1!',
      company: 'Managed Co',
      role: 'user',
    });
    expect(created.statusCode).toBe(201);
    const createdId = created.json().userId as string;

    // Cannot demote or disable self
    expect((await dash(admin, 'PATCH', `/api/admin/users/${meRes.json().id}`, { role: 'user' })).statusCode).toBe(400);
    expect((await dash(admin, 'PATCH', `/api/admin/users/${meRes.json().id}`, { disabled: true })).statusCode).toBe(400);

    // Disable created user -> login returns 403
    expect((await dash(admin, 'PATCH', `/api/admin/users/${createdId}`, { disabled: true })).statusCode).toBe(200);
    const blockedLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { [CSRF_HEADER]: '1' },
      payload: { email: 'managed@example.com', password: 'ManagedUser1!' },
    });
    expect(blockedLogin.statusCode).toBe(403);

    // Re-enable user -> login succeeds
    expect((await dash(admin, 'PATCH', `/api/admin/users/${createdId}`, { disabled: false })).statusCode).toBe(200);
    const okLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { [CSRF_HEADER]: '1' },
      payload: { email: 'managed@example.com', password: 'ManagedUser1!' },
    });
    expect(okLogin.statusCode).toBe(200);

    // Admin can list sessions across all tenants
    const sessions = (await dash(admin, 'GET', '/api/admin/sessions')).json();
    expect(sessions.data.length).toBeGreaterThanOrEqual(2);

    // Admin can inspect any user's full workspace and send a test message from their connected number
    const allUsers = (await dash(admin, 'GET', '/api/admin/users')).json().data as { id: string; email: string }[];
    const userA = allUsers.find((u) => u.email === A.email)!;
    const wsRes = await dash(admin, 'GET', `/api/admin/users/${userA.id}/workspace`);
    expect(wsRes.statusCode).toBe(200);
    const ws = wsRes.json();
    expect(ws.user.email).toBe(A.email);
    expect(ws.sessions.length).toBeGreaterThanOrEqual(1);
    expect(ws.apiKeys.length).toBeGreaterThanOrEqual(1);

    const adminSend = await dash(admin, 'POST', `/api/admin/sessions/${A.sessionId}/test-message`, {
      to: '+8801712345678',
      text: 'Admin test send',
    });
    expect(adminSend.statusCode).toBe(202);
    const adminMsgId = adminSend.json().id as string;
    const adminPoll = await dash(admin, 'GET', `/api/admin/messages/${adminMsgId}`);
    expect(adminPoll.statusCode).toBe(200);
    expect(adminPoll.json().status).toBe('queued');
  });

  it('never writes API keys, passwords or message bodies to the logs', () => {
    const out = lines.join('');
    expect(out.length).toBeGreaterThan(0);
    for (const secret of [A.key, B.key, A.password, B.password, 'Your code is 4821', 'private to A', 'Order #1 shipped']) {
      expect(out).not.toContain(secret);
    }
  });
});
