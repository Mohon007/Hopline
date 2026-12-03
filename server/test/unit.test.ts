import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { normalizePhone, PhoneError } from '../src/phone.js';
import {
  Encryptor,
  generateApiKey,
  hashApiKey,
  hashPassword,
  signWebhook,
  verifyPassword,
  verifyWebhookSignature,
} from '../src/crypto.js';
import { isPublicAddress, PermanentWebhookError, resolveAllowed, safePost, validateWebhookUrl } from '../src/webhooks/safeHttp.js';
import { buildSignedHeaders, HEADER } from '../src/webhooks/deliver.js';
import { RateLimiter } from '../src/api/rateLimit.js';
import { captureLogger } from './helpers.js';
import { createBaileysLogger } from '../src/logger.js';
import { isConnectionError } from '../src/worker/sendProcessor.js';

describe('phone numbers', () => {
  it('accepts international formats and builds the JID', () => {
    for (const input of ['+8801712345678', '8801712345678', '00880 1712-345678', '+880 (1712) 345678']) {
      expect(normalizePhone(input)).toEqual({ e164: '+8801712345678', digits: '8801712345678', jid: '8801712345678@s.whatsapp.net' });
    }
    expect(normalizePhone('+14155552671').digits).toBe('14155552671');
  });

  it('rejects local, malformed and impossible numbers', () => {
    for (const bad of ['01712345678', 'abc', '+12', '+8801712345678999999', '', '880-17']) {
      expect(() => normalizePhone(bad)).toThrow(PhoneError);
    }
    expect(() => normalizePhone(12345 as unknown as string)).toThrow(PhoneError);
  });
});

describe('encryption', () => {
  const enc = new Encryptor(randomBytes(32));

  it('round-trips and binds ciphertext to its associated data', () => {
    const blob = enc.encrypt('signal-key-material', 'session-1/pre-key/7');
    expect(blob.includes(Buffer.from('signal-key-material'))).toBe(false);
    expect(enc.decryptString(blob, 'session-1/pre-key/7')).toBe('signal-key-material');
    expect(() => enc.decrypt(blob, 'session-2/pre-key/7')).toThrow();
  });

  it('detects tampering and wrong keys', () => {
    const blob = enc.encrypt('x', 'a');
    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] ^= 1;
    expect(() => enc.decrypt(tampered, 'a')).toThrow();
    expect(() => new Encryptor(randomBytes(32)).decrypt(blob, 'a')).toThrow();
  });
});

describe('passwords and API keys', () => {
  it('hashes passwords with scrypt and verifies them', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(h).not.toContain('correct horse');
    expect(await verifyPassword('correct horse battery', h)).toBe(true);
    expect(await verifyPassword('wrong password!!', h)).toBe(false);
  });

  it('generates high-entropy API keys and stores only a hash', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a.key).not.toBe(b.key);
    expect(a.key.startsWith('hl_live_')).toBe(true);
    expect(a.key.length).toBeGreaterThan(40);
    expect(a.hash).toBe(hashApiKey(a.key));
    expect(a.hash).not.toContain(a.key.slice(8));
    expect(a.key.startsWith(a.prefix)).toBe(true);
  });
});

describe('webhook signatures', () => {
  const secret = 'whsec_test';
  const body = JSON.stringify({ id: 'evt', type: 'message.received', data: { text: 'hi' } });

  it('verifies a correctly signed payload', () => {
    const now = Date.now();
    const h = buildSignedHeaders('Hopline', secret, 'evt-1', 'message.received', body, now);
    expect(h[HEADER.signature]).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(
      verifyWebhookSignature({
        secret,
        signatureHeader: h[HEADER.signature],
        timestampHeader: h[HEADER.timestamp],
        eventIdHeader: h[HEADER.id],
        rawBody: body,
        now: Math.floor(now / 1000),
      }),
    ).toBe(true);
  });

  it('rejects tampered body, event id, secret, and stale timestamps', () => {
    const ts = Math.floor(Date.now() / 1000);
    const sig = `t=${ts},v1=${signWebhook(secret, ts, 'evt-1', body)}`;
    const base = { secret, signatureHeader: sig, timestampHeader: String(ts), eventIdHeader: 'evt-1', rawBody: body, now: ts };
    expect(verifyWebhookSignature(base)).toBe(true);
    expect(verifyWebhookSignature({ ...base, rawBody: body.replace('hi', 'yo') })).toBe(false);
    expect(verifyWebhookSignature({ ...base, eventIdHeader: 'evt-2' })).toBe(false);
    expect(verifyWebhookSignature({ ...base, secret: 'whsec_other' })).toBe(false);
    expect(verifyWebhookSignature({ ...base, now: ts + 3600 })).toBe(false);
  });
});

describe('SSRF protection', () => {
  it('classifies addresses', () => {
    const blocked = [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
      '0.0.0.0', '255.255.255.255', '224.0.0.1', '198.18.0.1', '192.0.2.1', '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1',
      '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:7f00:1::', '2001:db8::1', 'not-an-ip',
    ];
    for (const ip of blocked) expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ['93.184.216.34', '1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) expect(isPublicAddress(ip), ip).toBe(true);
  });

  it('only accepts https URLs without credentials', () => {
    expect(() => validateWebhookUrl('http://example.com/hook')).toThrow(PermanentWebhookError);
    expect(() => validateWebhookUrl('ftp://example.com')).toThrow(PermanentWebhookError);
    expect(() => validateWebhookUrl('https://user:pw@example.com')).toThrow(PermanentWebhookError);
    expect(validateWebhookUrl('https://example.com/hook').hostname).toBe('example.com');
  });

  it('blocks private, loopback and internal hosts before connecting', async () => {
    await expect(resolveAllowed('127.0.0.1')).rejects.toBeInstanceOf(PermanentWebhookError);
    await expect(resolveAllowed('localhost')).rejects.toBeInstanceOf(PermanentWebhookError);
    await expect(resolveAllowed('api.localhost')).rejects.toBeInstanceOf(PermanentWebhookError);
    const resolve = async (h: string) =>
      h === 'mixed.test' ? [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }] : [{ address: '172.18.0.4', family: 4 }];
    await expect(resolveAllowed('redis', { resolve })).rejects.toBeInstanceOf(PermanentWebhookError); // Docker service name
    await expect(resolveAllowed('mixed.test', { resolve })).rejects.toBeInstanceOf(PermanentWebhookError);
    await expect(safePost('https://169.254.169.254/latest', '{}', {}, { timeoutMs: 1000 })).rejects.toBeInstanceOf(PermanentWebhookError);
    await expect(safePost('https://[::1]/x', '{}', {}, { timeoutMs: 1000 })).rejects.toBeInstanceOf(PermanentWebhookError);
  });

  it('validates redirect targets and only follows 307/308', async () => {
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
      hits.push(req.url!);
      if (req.url === '/to-internal') res.writeHead(307, { location: `http://internal.test:${port()}/admin` }).end();
      else if (req.url === '/found') res.writeHead(302, { location: '/ok' }).end();
      else if (req.url === '/to-ok') res.writeHead(308, { location: '/ok' }).end();
      else res.writeHead(200).end('ok');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = () => (server.address() as AddressInfo).port;
    // Test-only policy: "public.test" is the allowed endpoint (served locally), "internal.test" is private.
    const opts = {
      timeoutMs: 2000,
      allowHttp: true,
      isAllowedAddress: (ip: string) => ip === '127.0.0.1',
      resolve: async (h: string) => (h === 'public.test' ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.9.8.7', family: 4 }]),
    };
    try {
      expect((await safePost(`http://public.test:${port()}/ok`, '{}', {}, opts)).status).toBe(200);
      expect((await safePost(`http://public.test:${port()}/to-ok`, '{}', {}, opts)).status).toBe(200);
      await expect(safePost(`http://public.test:${port()}/to-internal`, '{}', {}, opts)).rejects.toThrow(/private or internal/);
      await expect(safePost(`http://public.test:${port()}/found`, '{}', {}, opts)).rejects.toThrow(/only 307\/308/);
      expect(hits).not.toContain('/admin');
    } finally {
      server.close();
    }
  });
});

describe('rate limiter', () => {
  it('falls back to memory when Redis is unavailable', async () => {
    const rl = new RateLimiter(null, 'test', 3);
    const results = [];
    for (let i = 0; i < 4; i++) results.push((await rl.hit('tenant-a')).allowed);
    expect(results).toEqual([true, true, true, false]);
    expect((await rl.hit('tenant-b')).allowed).toBe(true);
  });
});

describe('logging hygiene', () => {
  it('redacts message bodies, QR codes, keys and secrets', () => {
    const { logger, lines } = captureLogger();
    logger.info({ text: 'hello customer', qr: '2@QRDATA', apiKey: 'hl_live_x', password: 'pw', nested: { body: 'b', secret: 's' } }, 'msg');
    const out = lines.join('');
    for (const s of ['hello customer', '2@QRDATA', 'hl_live_x', '"pw"', '"b"', '"s"']) expect(out).not.toContain(s);
    expect(out).toContain('[redacted]');
  });

  it('Baileys logger keeps only short messages and drops protocol objects', () => {
    const { logger, lines } = captureLogger();
    const bl = createBaileysLogger(logger, 'sess-1');
    bl.debug({ node: 'secret-debug' }, 'debug line');
    bl.warn({ qr: '2@SECRETQR', node: { content: 'message body' } }, 'warn line');
    const out = lines.join('');
    expect(out).toContain('warn line');
    expect(out).not.toContain('debug line');
    expect(out).not.toContain('SECRETQR');
    expect(out).not.toContain('message body');
  });
});

describe('send error classification', () => {
  it('treats connection drops as uncertain', () => {
    expect(isConnectionError(Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } }))).toBe(true);
    expect(isConnectionError(new Error('Timed Out'))).toBe(true);
    expect(isConnectionError(new Error('invalid media type'))).toBe(false);
  });
});
