export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Same-origin JSON client. Mutations carry the CSRF header the API requires. */
export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  const headers: Record<string, string> = { 'x-hopline-csrf': '1' };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(res.status, data?.error?.code ?? 'error', data?.error?.message ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export type SessionStatus =
  | 'new'
  | 'connecting'
  | 'qr'
  | 'qr_timeout'
  | 'connected'
  | 'reconnecting'
  | 'logged_out'
  | 'stopped'
  | 'failed';

export type WaSession = {
  id: string;
  name: string;
  status: SessionStatus;
  phoneNumber: string | null;
  displayName: string | null;
  lastError: string | null;
  busy: boolean;
  connectedAt: string | null;
  createdAt: string;
  qr?: string | null;
  qrExpiresAt?: string | null;
};

export type ApiKey = { id: string; name: string; prefix: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null };

export type Message = {
  id: string;
  sessionId: string;
  direction: 'in' | 'out';
  to?: string;
  from?: string;
  type: string;
  text: string | null;
  status: string;
  error: string | null;
  createdAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
};

export type Webhook = { id: string; url: string; events: string[]; enabled: boolean; createdAt: string };

export type Delivery = {
  id: string;
  eventType: string;
  status: 'pending' | 'succeeded' | 'failed';
  attempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: string;
};

export type Me = { id: string; email: string; tenantName: string };
export type PublicConfig = { appName: string; signupEnabled: boolean; publicUrl: string | null };

export const fmtDate = (v: string | null | undefined) => (v ? new Date(v).toLocaleString() : '—');
