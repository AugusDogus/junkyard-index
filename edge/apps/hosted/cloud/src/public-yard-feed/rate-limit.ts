import { extractClientIp } from "../mcp/rate-limit.ts";

const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 60;
const MAX_TRACKED_KEYS = 4_000;

export interface PublicFeedRateLimitResult {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

export interface PublicFeedRateLimiter {
  readonly check: (key: string, nowMs: number) => PublicFeedRateLimitResult;
}

export function createPublicFeedRateLimiter(
  limitPerMinute: number = MAX_REQUESTS_PER_WINDOW,
): PublicFeedRateLimiter {
  const buckets = new Map<string, number[]>();

  return {
    check(key: string, nowMs: number): PublicFeedRateLimitResult {
      const cutoff = nowMs - WINDOW_MS;
      const existing = buckets.get(key) ?? [];
      const recent = existing.filter((ts) => ts > cutoff);

      if (recent.length >= limitPerMinute) {
        buckets.set(key, recent);
        const oldest = recent[0] ?? nowMs;
        const retryAfterSeconds = Math.max(1, Math.ceil((oldest + WINDOW_MS - nowMs) / 1000));

        return { allowed: false, remaining: 0, retryAfterSeconds };
      }

      recent.push(nowMs);
      buckets.set(key, recent);

      if (buckets.size > MAX_TRACKED_KEYS) {
        const firstKey = buckets.keys().next().value;

        if (firstKey !== undefined) buckets.delete(firstKey);
      }

      return {
        allowed: true,
        remaining: Math.max(0, limitPerMinute - recent.length),
        retryAfterSeconds: 0,
      };
    },
  };
}

const defaultPublicFeedLimiter = createPublicFeedRateLimiter();

export function checkPublicFeedRateLimit(
  headers: Readonly<Record<string, string | undefined>>,
  nowMs: number,
  limiter: PublicFeedRateLimiter = defaultPublicFeedLimiter,
): PublicFeedRateLimitResult {
  return limiter.check(extractClientIp(headers), nowMs);
}
