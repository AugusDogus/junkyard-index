import type { PlanTier } from "~/lib/plans";
import type { CustomerStateLike } from "./plan-tier";
import { createTierCache } from "./tier-cache";

export interface PlanTierService {
  getPlanTier(userId: string): Promise<PlanTier>;
  getAuthoritativePlanTier(userId: string): Promise<PlanTier>;
  rememberPlanTierFromSnapshot(userId: string, tier: PlanTier): void;
  beginTierSnapshot(
    userId: string,
    stateAt: string | null,
  ): Disposable & {
    remember(tier: PlanTier): void;
  };
}

export function createPlanTierService(options: {
  fetchCustomerState: (externalId: string) => Promise<CustomerStateLike>;
  resolveTier: (state: CustomerStateLike) => PlanTier;
  ttlMs?: number;
  onError?: (userId: string, error: unknown) => void;
}): PlanTierService {
  const {
    fetchCustomerState,
    resolveTier,
    ttlMs = 60_000,
    onError = (userId, error) =>
      console.error(
        `Failed to resolve plan tier from Polar for user ${userId}.`,
        error,
      ),
  } = options;
  const cache = createTierCache(ttlMs);

  // The ledger orders non-overlapping deliveries. Only concurrent callbacks need a local watermark.
  const pending = new Map<
    string,
    { operations: number; latestEventAt: string | null }
  >();

  function beginTierSnapshot(userId: string, eventAt: string | null) {
    const state = pending.get(userId) ?? { operations: 0, latestEventAt: null };
    const eventAtStart = state.latestEventAt;
    pending.set(userId, state);
    state.operations++;
    return {
      [Symbol.dispose]() {
        if (--state.operations === 0) pending.delete(userId);
      },
      remember(tier: PlanTier) {
        if (eventAt === null) {
          // Polar reads have no event time. A committed signed change takes precedence.
          if (state.latestEventAt !== eventAtStart) return;
        } else {
          if (state.latestEventAt !== null && eventAt <= state.latestEventAt)
            return;
          state.latestEventAt = eventAt;
        }
        cache.set(userId, tier);
      },
    };
  }

  async function fetchResolved(userId: string): Promise<PlanTier> {
    using snapshot = beginTierSnapshot(userId, null);
    const tier = resolveTier(await fetchCustomerState(userId));
    snapshot.remember(tier);
    return tier;
  }

  const resolveAuthoritative = async (userId: string): Promise<PlanTier> => {
    try {
      return await fetchResolved(userId);
    } catch (error) {
      onError(userId, error);
      throw error;
    }
  };

  return {
    async getPlanTier(userId) {
      const cached = cache.get(userId);
      if (cached !== null) return cached;
      try {
        return await fetchResolved(userId);
      } catch (error) {
        onError(userId, error);
        return "free";
      }
    },
    getAuthoritativePlanTier: resolveAuthoritative,
    rememberPlanTierFromSnapshot: cache.set,
    beginTierSnapshot,
  };
}
