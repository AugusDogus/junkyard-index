import type { Effect } from "effect";
import type { OpenBountyCandidate } from "../bounties/yard-match.ts";
import type { readSearchVisibility } from "../search-visibility.ts";
import type { YardTaxon } from "./stored-context.ts";

type SearchVisibilitySnapshot = Effect.Success<ReturnType<typeof readSearchVisibility>>;

export interface BodyClassCache {
  readonly get: (pattern: string, now: number) => string | null | undefined;
  readonly set: (pattern: string, bodyClass: string | null, now: number) => void;
}

interface YardReadCacheOptions {
  readonly maxTaxonomyEntries?: number;
  readonly visibilityTtlMs?: number;
  readonly bountiesTtlMs?: number;
  readonly maxBodyClassEntries?: number;
  readonly bodyClassPositiveTtlMs?: number;
  readonly bodyClassMissingTtlMs?: number;
}

const DEFAULT_TAXONOMY_MAX_ENTRIES = 2;
const DEFAULT_VISIBILITY_TTL_MS = 30_000;
const DEFAULT_BOUNTIES_TTL_MS = 30_000;
const DEFAULT_BODY_CLASS_MAX_ENTRIES = 4_096;
const DEFAULT_BODY_CLASS_POSITIVE_TTL_MS = 3_600_000;
const DEFAULT_BODY_CLASS_MISSING_TTL_MS = 300_000;

interface TimedEntry<A> {
  readonly value: A;
  readonly fetchedAt: number;
}

interface BodyClassEntry {
  readonly bodyClass: string | null;
  readonly fetchedAt: number;
  readonly expiresAt: number;
}

function createBodyClassCache(options?: {
  readonly maxEntries?: number;
  readonly positiveTtlMs?: number;
  readonly missingTtlMs?: number;
}): BodyClassCache {
  const maxEntries = options?.maxEntries ?? DEFAULT_BODY_CLASS_MAX_ENTRIES;
  const positiveTtlMs = options?.positiveTtlMs ?? DEFAULT_BODY_CLASS_POSITIVE_TTL_MS;
  const missingTtlMs = options?.missingTtlMs ?? DEFAULT_BODY_CLASS_MISSING_TTL_MS;
  const entries = new Map<string, BodyClassEntry>();

  return {
    get: (pattern, now) => {
      const entry = entries.get(pattern);

      if (entry === undefined) return undefined;

      if (now < entry.fetchedAt || now >= entry.expiresAt) {
        entries.delete(pattern);

        return undefined;
      }

      entries.delete(pattern);
      entries.set(pattern, entry);

      return entry.bodyClass;
    },
    set: (pattern, bodyClass, now) => {
      if (maxEntries <= 0) return;

      const ttlMs = bodyClass !== null ? positiveTtlMs : missingTtlMs;

      if (ttlMs <= 0) return;

      entries.delete(pattern);
      entries.set(pattern, { bodyClass, fetchedAt: now, expiresAt: now + ttlMs });

      if (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;

        if (oldest !== undefined) entries.delete(oldest);
      }
    },
  };
}

/**
 * Finished-data-only per-isolate cache for yard page metadata and shared lookup reads.
 * Never stores in-flight Promises or Effect Deferreds across Cloudflare Worker requests.
 */
function create(options?: YardReadCacheOptions) {
  const maxTaxonomyEntries = options?.maxTaxonomyEntries ?? DEFAULT_TAXONOMY_MAX_ENTRIES;
  const visibilityTtlMs = options?.visibilityTtlMs ?? DEFAULT_VISIBILITY_TTL_MS;
  const bountiesTtlMs = options?.bountiesTtlMs ?? DEFAULT_BOUNTIES_TTL_MS;
  const taxonomy = new Map<string, readonly (typeof YardTaxon.Type)[]>();
  let visibility: TimedEntry<SearchVisibilitySnapshot> | null = null;
  let bounties: TimedEntry<readonly OpenBountyCandidate[]> | null = null;

  const bodyClasses = createBodyClassCache({
    ...(options?.maxBodyClassEntries !== undefined
      ? { maxEntries: options.maxBodyClassEntries }
      : undefined),
    ...(options?.bodyClassPositiveTtlMs !== undefined
      ? { positiveTtlMs: options.bodyClassPositiveTtlMs }
      : undefined),
    ...(options?.bodyClassMissingTtlMs !== undefined
      ? { missingTtlMs: options.bodyClassMissingTtlMs }
      : undefined),
  });

  const rememberTaxonomy = (version: string, value: readonly (typeof YardTaxon.Type)[]): void => {
    if (maxTaxonomyEntries <= 0) return;

    taxonomy.delete(version);
    taxonomy.set(version, value);

    if (taxonomy.size > maxTaxonomyEntries) {
      const oldest = taxonomy.keys().next().value;

      if (oldest !== undefined) taxonomy.delete(oldest);
    }
  };

  return {
    getTaxonomy: (version: string): readonly (typeof YardTaxon.Type)[] | undefined => {
      const hit = taxonomy.get(version);

      if (hit !== undefined) rememberTaxonomy(version, hit);

      return hit;
    },
    setTaxonomy: rememberTaxonomy,
    getVisibility: (now: number): TimedEntry<SearchVisibilitySnapshot> | undefined => {
      if (
        visibility === null ||
        visibilityTtlMs <= 0 ||
        now < visibility.fetchedAt ||
        now - visibility.fetchedAt >= visibilityTtlMs
      ) {
        return undefined;
      }

      return visibility;
    },
    setVisibility: (now: number, value: SearchVisibilitySnapshot): void => {
      if (visibilityTtlMs <= 0) return;

      visibility = { value, fetchedAt: now };
    },
    getBounties: (now: number): readonly OpenBountyCandidate[] | undefined => {
      if (
        bounties === null ||
        bountiesTtlMs <= 0 ||
        now < bounties.fetchedAt ||
        now - bounties.fetchedAt >= bountiesTtlMs
      ) {
        return undefined;
      }

      return bounties.value;
    },
    setBounties: (now: number, value: readonly OpenBountyCandidate[]): void => {
      if (bountiesTtlMs <= 0) return;

      bounties = { value, fetchedAt: now };
    },
    bodyClasses,
  } as const;
}

export type YardReadCache = ReturnType<typeof create>;

export const YardReadCache = {
  create,
  createBodyClassCache,
} as const;
