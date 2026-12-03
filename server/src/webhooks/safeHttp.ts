import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import ipaddr from 'ipaddr.js';

/** The request must not be retried (bad URL, blocked address, redirect not allowed...). */
export class PermanentWebhookError extends Error {}

// Extra ranges on top of ipaddr.js' classification (documentation, benchmarking, NAT64, 6to4, Teredo...).
const EXTRA_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8],
  ['100.64.0.0', 10],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['240.0.0.0', 4],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fec0::', 10],
].map(([a, b]) => [a as string, b as number]);

/**
 * True only for globally routable unicast addresses. Blocks private, loopback, link-local,
 * CGNAT, multicast, reserved and IPv4-mapped/embedded forms of those. Docker service names,
 * host.docker.internal and the host gateway resolve to private ranges and are blocked too.
 */
export function isPublicAddress(ip: string): boolean {
  if (!ipaddr.isValid(ip)) return false;
  let addr = ipaddr.parse(ip);
  if (addr.kind() === 'ipv6' && (addr as ipaddr.IPv6).isIPv4MappedAddress()) {
    addr = (addr as ipaddr.IPv6).toIPv4Address();
  }
  if (addr.range() !== 'unicast') return false;
  for (const [base, bits] of EXTRA_BLOCKED) {
    const b = ipaddr.parse(base);
    if (b.kind() === addr.kind() && addr.match(b, bits)) return false;
  }
  return true;
}

export type SafeHttpOptions = {
  timeoutMs: number;
  maxRedirects?: number;
  /** Tests only: allow plain http and a custom address policy / resolver. */
  allowHttp?: boolean;
  isAllowedAddress?: (ip: string) => boolean;
  resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
};

const defaultResolve = (host: string) => dns.promises.lookup(host, { all: true, verbatim: true });

/** Resolves a hostname and fails unless every address is allowed. */
export async function resolveAllowed(host: string, opts: Pick<SafeHttpOptions, 'isAllowedAddress' | 'resolve'> = {}) {
  const allowed = opts.isAllowedAddress ?? isPublicAddress;
  if (net.isIP(host)) {
    if (!allowed(host)) throw new PermanentWebhookError('Webhook URL points to a private or internal address');
    return [{ address: host, family: net.isIP(host) }];
  }
  if (/^localhost$/i.test(host) || host.toLowerCase().endsWith('.localhost')) {
    throw new PermanentWebhookError('Webhook URL points to a private or internal address');
  }
  let addrs: { address: string; family: number }[];
  try {
    addrs = await (opts.resolve ?? defaultResolve)(host);
  } catch {
    throw new Error(`Could not resolve webhook host`);
  }
  if (!addrs.length) throw new Error('Could not resolve webhook host');
  if (addrs.some((a) => !allowed(a.address))) {
    throw new PermanentWebhookError('Webhook URL points to a private or internal address');
  }
  return addrs;
}

export function validateWebhookUrl(raw: string, allowHttp = false): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new PermanentWebhookError('Webhook URL is not a valid URL');
  }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) {
    throw new PermanentWebhookError('Webhook URL must use https://');
  }
  if (u.username || u.password) throw new PermanentWebhookError('Webhook URL must not contain credentials');
  return u;
}

/**
 * POSTs a body with SSRF protection. The connection uses the address that was validated
 * (custom lookup), so DNS rebinding between the check and the connect is not possible.
 * Only 307/308 redirects are followed, each target validated the same way.
 */
export async function safePost(
  rawUrl: string,
  body: string,
  headers: Record<string, string>,
  opts: SafeHttpOptions,
): Promise<{ status: number }> {
  let url = validateWebhookUrl(rawUrl, opts.allowHttp);
  const maxRedirects = opts.maxRedirects ?? 3;
  for (let hop = 0; ; hop++) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addrs = await resolveAllowed(host, opts);
    const res = await requestOnce(url, host, addrs, body, headers, opts.timeoutMs);
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      if (res.status !== 307 && res.status !== 308) {
        throw new PermanentWebhookError(`Endpoint redirected with ${res.status}; only 307/308 redirects are followed`);
      }
      if (!res.location) throw new PermanentWebhookError('Redirect without Location header');
      if (hop >= maxRedirects) throw new PermanentWebhookError('Too many redirects');
      url = validateWebhookUrl(new URL(res.location, url).toString(), opts.allowHttp);
      continue;
    }
    return { status: res.status };
  }
}

function requestOnce(
  url: URL,
  host: string,
  addrs: { address: string; family: number }[],
  body: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; location?: string }> {
  // Hand Node only the pre-validated addresses.
  const lookup = ((_h: string, options: dns.LookupOptions, cb: (...args: unknown[]) => void) => {
    if (options?.all) cb(null, addrs);
    else cb(null, addrs[0].address, addrs[0].family);
  }) as unknown as net.LookupFunction;

  const mod = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: host,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: 'POST',
        headers: { ...headers, 'content-length': Buffer.byteLength(body).toString() },
        lookup,
        agent: false,
        servername: net.isIP(host) ? undefined : host,
        timeout: timeoutMs,
      },
      (res) => {
        // Drain (up to 64 KB) and discard the body; only the status matters.
        let read = 0;
        res.on('data', (c: Buffer) => {
          read += c.length;
          if (read > 64 * 1024) res.destroy();
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, location: res.headers.location }));
        res.on('close', () => resolve({ status: res.statusCode ?? 0, location: res.headers.location }));
        res.on('error', () => resolve({ status: res.statusCode ?? 0, location: res.headers.location }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('Webhook request timed out')));
    req.on('error', (err) => reject(err));
    req.end(body);
  });
}
