import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .optional()
    .transform((v) => (v === undefined ? def : v === 'true' || v === '1' || v === 'yes'));

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().int().min(min).max(max).default(def);

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    APP_NAME: z.string().min(1).max(40).default('Hopline'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

    HOST: z.string().default('0.0.0.0'),
    PORT: int(8080, 1, 65535),
    WORKER_HEALTH_PORT: int(8081, 1, 65535),
    PUBLIC_URL: z.string().url().optional(),
    TRUST_PROXY: z.string().optional(),
    COOKIE_SECURE: z.enum(['true', 'false']).optional(),
    SIGNUP_ENABLED: bool(true),
    SEED_ADMIN_EMAIL: z.string().trim().toLowerCase().email().max(320).optional(),
    SEED_ADMIN_PASSWORD: z.string().min(8).max(200).optional(),
    SEED_ADMIN_COMPANY: z.string().trim().min(1).max(200).optional(),

    DB_DRIVER: z.enum(['tedious', 'msnodesqlv8']).default('tedious'),
    DB_HOST: z.string().optional(),
    DB_PORT: int(1433, 1, 65535),
    DB_NAME: z.string().optional(),
    DB_USER: z.string().optional(),
    DB_PASSWORD: z.string().optional(),
    DB_ENCRYPT: bool(true),
    DB_TRUST_SERVER_CERT: bool(false),
    DB_POOL_MAX: int(10, 1, 100),
    // Only for DB_DRIVER=msnodesqlv8 (local Windows development).
    DB_CONNECTION_STRING: z.string().optional(),

    REDIS_URL: z.string().default('redis://127.0.0.1:6379'),
    QUEUE_PREFIX: z.string().regex(/^[a-z0-9_-]+$/i).default('hopline'),

    // 32 random bytes, base64. Encrypts WhatsApp credentials and webhook secrets.
    DATA_ENCRYPTION_KEY: z.string().min(1, 'DATA_ENCRYPTION_KEY is required'),

    API_RATE_LIMIT_PER_MINUTE: int(60, 1, 100_000),
    LOGIN_RATE_LIMIT_PER_MINUTE: int(10, 1, 1000),
    MAX_SESSIONS_PER_TENANT: int(3, 1, 1000),
    MAX_API_KEYS_PER_TENANT: int(20, 1, 1000),
    MAX_WEBHOOKS_PER_TENANT: int(5, 1, 100),
    SEND_MIN_INTERVAL_MS: int(1500, 0, 60_000),
    SEND_CONCURRENCY: int(4, 1, 64),
    WEBHOOK_TIMEOUT_MS: int(10_000, 1000, 60_000),
    WEBHOOK_MAX_ATTEMPTS: int(8, 1, 20),
    SESSION_TTL_HOURS: int(24 * 7, 1, 24 * 90),
    REMEMBER_SESSION_TTL_HOURS: int(24 * 30, 1, 24 * 365),
  })
  .superRefine((v, ctx) => {
    if (v.DB_DRIVER === 'tedious') {
      for (const k of ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'] as const) {
        if (!v[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required` });
      }
    } else if (!v.DB_CONNECTION_STRING) {
      ctx.addIssue({ code: 'custom', path: ['DB_CONNECTION_STRING'], message: 'required for msnodesqlv8' });
    }
    const key = Buffer.from(v.DATA_ENCRYPTION_KEY, 'base64');
    if (key.length !== 32) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATA_ENCRYPTION_KEY'],
        message: 'must be 32 random bytes encoded as base64 (openssl rand -base64 32)',
      });
    }
    if (!!v.SEED_ADMIN_EMAIL !== !!v.SEED_ADMIN_PASSWORD) {
      ctx.addIssue({
        code: 'custom',
        path: [v.SEED_ADMIN_EMAIL ? 'SEED_ADMIN_PASSWORD' : 'SEED_ADMIN_EMAIL'],
        message: 'SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD must be set together',
      });
    }
  });

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join('\n')}`);
  }
  const v = parsed.data;
  return {
    env: v.NODE_ENV,
    appName: v.APP_NAME,
    logLevel: v.LOG_LEVEL,
    host: v.HOST,
    port: v.PORT,
    workerHealthPort: v.WORKER_HEALTH_PORT,
    publicUrl: v.PUBLIC_URL?.replace(/\/+$/, ''),
    trustProxy: parseTrustProxy(v.TRUST_PROXY),
    cookieSecure: v.COOKIE_SECURE ? v.COOKIE_SECURE === 'true' : v.NODE_ENV === 'production',
    signupEnabled: v.SIGNUP_ENABLED,
    seedAdmin:
      v.SEED_ADMIN_EMAIL && v.SEED_ADMIN_PASSWORD
        ? { email: v.SEED_ADMIN_EMAIL, password: v.SEED_ADMIN_PASSWORD, company: v.SEED_ADMIN_COMPANY ?? `${v.APP_NAME} Admin` }
        : null,
    db: {
      driver: v.DB_DRIVER,
      host: v.DB_HOST ?? '',
      port: v.DB_PORT,
      name: v.DB_NAME ?? '',
      user: v.DB_USER ?? '',
      password: v.DB_PASSWORD ?? '',
      encrypt: v.DB_ENCRYPT,
      trustServerCertificate: v.DB_TRUST_SERVER_CERT,
      poolMax: v.DB_POOL_MAX,
      connectionString: v.DB_CONNECTION_STRING,
    },
    redisUrl: v.REDIS_URL,
    queuePrefix: v.QUEUE_PREFIX,
    encryptionKey: Buffer.from(v.DATA_ENCRYPTION_KEY, 'base64'),
    limits: {
      apiPerMinute: v.API_RATE_LIMIT_PER_MINUTE,
      loginPerMinute: v.LOGIN_RATE_LIMIT_PER_MINUTE,
      sessionsPerTenant: v.MAX_SESSIONS_PER_TENANT,
      apiKeysPerTenant: v.MAX_API_KEYS_PER_TENANT,
      webhooksPerTenant: v.MAX_WEBHOOKS_PER_TENANT,
    },
    send: { minIntervalMs: v.SEND_MIN_INTERVAL_MS, concurrency: v.SEND_CONCURRENCY },
    webhook: { timeoutMs: v.WEBHOOK_TIMEOUT_MS, maxAttempts: v.WEBHOOK_MAX_ATTEMPTS },
    sessionTtlHours: v.SESSION_TTL_HOURS,
    rememberSessionTtlHours: v.REMEMBER_SESSION_TTL_HOURS,
  };
}

function parseTrustProxy(v: string | undefined): boolean | number | string {
  if (!v || v === 'false') return false;
  if (v === 'true') return true;
  if (/^\d+$/.test(v)) return Number(v);
  return v; // comma separated IPs / CIDRs
}
