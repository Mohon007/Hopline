import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
  type ScryptOptions,
} from 'node:crypto';

const scrypt = (pw: string, salt: Buffer, len: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) =>
    scryptCb(pw, salt, len, opts, (err, key) => (err ? reject(err) : resolve(key))),
  );

/** AES-256-GCM with associated data. Blob layout: [version=1][iv 12][tag 16][ciphertext]. */
export class Encryptor {
  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new Error('encryption key must be 32 bytes');
  }

  encrypt(plain: Buffer | string, aad: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const data = Buffer.concat([cipher.update(typeof plain === 'string' ? Buffer.from(plain, 'utf8') : plain), cipher.final()]);
    return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), data]);
  }

  decrypt(blob: Buffer, aad: string): Buffer {
    if (blob.length < 29 || blob[0] !== 1) throw new Error('unsupported ciphertext');
    const iv = blob.subarray(1, 13);
    const tag = blob.subarray(13, 29);
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(blob.subarray(29)), decipher.final()]);
  }

  encryptString(plain: string, aad: string) {
    return this.encrypt(plain, aad);
  }

  decryptString(blob: Buffer, aad: string) {
    return this.decrypt(blob, aad).toString('utf8');
  }
}

export const sha256Hex = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

export function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

// ---------- passwords (scrypt) ----------
const SCRYPT = { N: 1 << 15, r: 8, p: 1, keyLen: 32, maxmem: 64 * 1024 * 1024 };

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, SCRYPT.keyLen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// ---------- API keys ----------
export const API_KEY_PREFIX = 'hl_live_';

/** Returns the plaintext key (shown once), the display prefix and the hash stored in SQL. */
export function generateApiKey() {
  const key = API_KEY_PREFIX + randomToken(32);
  return { key, prefix: key.slice(0, API_KEY_PREFIX.length + 6), hash: hashApiKey(key) };
}

/** API keys carry 256 bits of entropy, so a fast hash is enough (no brute-force risk). */
export const hashApiKey = (key: string) => sha256Hex(key);

// ---------- webhooks ----------
export const generateWebhookSecret = () => 'whsec_' + randomToken(32);

export function signWebhook(secret: string, timestamp: number, eventId: string, rawBody: string) {
  return createHmac('sha256', secret).update(`${timestamp}.${eventId}.${rawBody}`).digest('hex');
}

/** Reference verifier (the same logic customers implement on their side). */
export function verifyWebhookSignature(opts: {
  secret: string;
  signatureHeader: string;
  timestampHeader: string;
  eventIdHeader: string;
  rawBody: string;
  toleranceSeconds?: number;
  now?: number;
}): boolean {
  const ts = Number(opts.timestampHeader);
  if (!Number.isFinite(ts)) return false;
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > (opts.toleranceSeconds ?? 300)) return false;
  const expected = signWebhook(opts.secret, ts, opts.eventIdHeader, opts.rawBody);
  const provided = /(?:^|,)\s*v1=([0-9a-f]{64})/.exec(opts.signatureHeader)?.[1];
  return !!provided && safeEqual(provided, expected);
}
