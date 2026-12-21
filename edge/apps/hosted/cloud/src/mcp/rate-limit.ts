type McpRateBucket = "general" | "tool_call";

export interface McpRateLimitPolicy {
  readonly windowMs: number;
  readonly maxGeneralRequests: number;
  readonly maxToolCalls: number;
  readonly maxEntries: number;
}

type McpRateLimitOutcome =
  | {
      readonly allowed: true;
      readonly remaining: number;
      readonly resetSeconds: number;
    }
  | {
      readonly allowed: false;
      readonly retryAfterSeconds: number;
    };

interface WindowCounter {
  count: number;
  resetAt: number;
}

const DEFAULT_POLICY: McpRateLimitPolicy = {
  windowMs: 60_000,
  maxGeneralRequests: 120,
  maxToolCalls: 30,
  maxEntries: 4096,
};

export interface McpRateLimiter {
  readonly check: (ip: string, bucket: McpRateBucket, nowMs: number) => McpRateLimitOutcome;
  readonly reset: () => void;
}

export function createMcpRateLimiter(overrides?: Partial<McpRateLimitPolicy>): McpRateLimiter {
  const policy: McpRateLimitPolicy = {
    windowMs: overrides?.windowMs ?? DEFAULT_POLICY.windowMs,
    maxGeneralRequests: overrides?.maxGeneralRequests ?? DEFAULT_POLICY.maxGeneralRequests,
    maxToolCalls: overrides?.maxToolCalls ?? DEFAULT_POLICY.maxToolCalls,
    maxEntries: overrides?.maxEntries ?? DEFAULT_POLICY.maxEntries,
  };

  const buckets = new Map<string, WindowCounter>();

  const pruneIfNeeded = (nowMs: number) => {
    if (buckets.size < policy.maxEntries) return;

    for (const [key, entry] of buckets) {
      if (entry.resetAt <= nowMs) {
        buckets.delete(key);
      }
    }

    while (buckets.size >= policy.maxEntries) {
      const oldestKey = buckets.keys().next().value;

      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  };

  const check = (ip: string, bucket: McpRateBucket, nowMs: number): McpRateLimitOutcome => {
    const normalizedIp = ip.trim().slice(0, 64) || "unknown";
    const key = `${bucket}:${normalizedIp}`;
    const limit = bucket === "tool_call" ? policy.maxToolCalls : policy.maxGeneralRequests;

    const existing = buckets.get(key);

    if (!existing || existing.resetAt <= nowMs) {
      pruneIfNeeded(nowMs);
      const resetAt = nowMs + policy.windowMs;
      buckets.set(key, { count: 1, resetAt });

      return {
        allowed: true,
        remaining: Math.max(0, limit - 1),
        resetSeconds: Math.max(1, Math.ceil(policy.windowMs / 1000)),
      };
    }

    if (existing.count >= limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)),
      };
    }

    existing.count += 1;

    return {
      allowed: true,
      remaining: Math.max(0, limit - existing.count),
      resetSeconds: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)),
    };
  };

  const reset = () => {
    buckets.clear();
  };

  return { check, reset };
}

export function extractClientIp(headers: Readonly<Record<string, string | undefined>>): string {
  const cfIp = headers["cf-connecting-ip"]?.trim();

  if (cfIp) return cfIp;

  const forwarded = headers["x-forwarded-for"]?.split(",")[0]?.trim();

  if (forwarded) return forwarded;

  return "unknown";
}
