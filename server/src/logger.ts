import { pino, type Logger, type LoggerOptions } from 'pino';

/**
 * Paths that must never reach the logs. Message bodies, QR codes, API keys, passwords,
 * credentials and cookies are redacted wherever they appear in a logged object.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["idempotency-key"]',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  '*.text',
  '*.body',
  '*.qr',
  '*.key',
  '*.apiKey',
  '*.secret',
  '*.password',
  '*.creds',
  '*.payload',
  'text',
  'body',
  'qr',
  'password',
  'secret',
  'apiKey',
];

export function createLogger(level: string, name: string, destination?: pino.DestinationStream): Logger {
  const opts: LoggerOptions = {
    name,
    level,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    base: { svc: name },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  return destination ? pino(opts, destination) : pino(opts);
}

/**
 * Baileys logs whole protocol nodes (including message content and QR data) at debug and
 * trace levels, and sometimes objects at warn. This adapter keeps only the level, the message
 * string and an error message, and drops everything else.
 */
export function createBaileysLogger(base: Logger, sessionId: string, level: 'warn' | 'error' = 'warn') {
  const order = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 } as const;
  const min = order[level];
  const make = (lvl: keyof typeof order) => (obj: unknown, msg?: string) => {
    if (order[lvl] < min) return;
    const text = typeof obj === 'string' ? obj : msg;
    const err = obj && typeof obj === 'object' && 'err' in obj ? (obj as { err?: { message?: string } }).err : undefined;
    const target = lvl === 'fatal' ? 'error' : lvl;
    base[target]({ sessionId, baileys: true, errMessage: err?.message }, String(text ?? '').slice(0, 300));
  };
  const logger = {
    level,
    trace: make('trace'),
    debug: make('debug'),
    info: make('info'),
    warn: make('warn'),
    error: make('error'),
    fatal: make('fatal'),
    child: () => logger,
  };
  return logger;
}
