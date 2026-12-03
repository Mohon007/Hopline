import type { Redis } from 'ioredis';

export type RateResult = { allowed: boolean; limit: number; remaining: number; resetSeconds: number };

/**
 * Fixed-window limiter. Uses Redis when it is reachable so limits hold across processes,
 * and falls back to process memory so a Redis outage never blocks accepting messages.
 */
export class RateLimiter {
  private readonly memory = new Map<string, { window: number; count: number }>();

  constructor(
    private readonly redis: Redis | null,
    private readonly prefix: string,
    private readonly limit: number,
    private readonly windowSeconds = 60,
  ) {}

  async hit(key: string): Promise<RateResult> {
    const nowSec = Math.floor(Date.now() / 1000);
    const window = Math.floor(nowSec / this.windowSeconds);
    const resetSeconds = (window + 1) * this.windowSeconds - nowSec;
    let count: number | null = null;
    if (this.redis && this.redis.status === 'ready') {
      try {
        const rkey = `${this.prefix}:rl:${key}:${window}`;
        const res = await Promise.race([
          this.redis.multi().incr(rkey).expire(rkey, this.windowSeconds + 5).exec(),
          new Promise<null>((r) => setTimeout(() => r(null), 500).unref()),
        ]);
        const n = res?.[0]?.[1];
        if (typeof n === 'number') count = n;
      } catch {
        count = null;
      }
    }
    if (count === null) {
      const e = this.memory.get(key);
      if (!e || e.window !== window) this.memory.set(key, { window, count: 1 });
      else e.count++;
      count = this.memory.get(key)!.count;
      if (this.memory.size > 10_000) for (const [k, v] of this.memory) if (v.window !== window) this.memory.delete(k);
    }
    return { allowed: count <= this.limit, limit: this.limit, remaining: Math.max(0, this.limit - count), resetSeconds };
  }
}
