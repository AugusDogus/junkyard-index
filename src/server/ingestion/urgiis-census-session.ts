import { Effect } from "effect";
import { UrgiisCensus, urgiisRunKind } from "./urgiis-census";
import { UrgiisCursor } from "./urgiis-cursor";
import { urgiisError } from "./urgiis-client";
import { urgiisFingerprint } from "./urgiis-traversal";
import type { UrgiisTenant } from "./urgiis-tenant";
import {
  URGIIS_CENSUS_SEEDS,
  type UrgiisCensusSeed,
} from "./urgiis-census-seeds";

export interface UrgiisCensusHistory {
  previousCursor?: unknown;
  /** In-memory equivalent of private Blob state for offline runners. */
  censusState?: unknown;
  loadCensus?: (path: string) => Promise<unknown>;
  /** Captured censuses, used over a missing or older accepted entry. */
  censusSeeds?: ReadonlyMap<string, UrgiisCensusSeed>;
}

/** The census the last chunk resumed from. Every chunk of a run starts from the
 * same one, and its hash covers all of it, so a match needs no second read. */
let lastResumed: {
  stateHash: string;
  tenants: readonly UrgiisTenant[];
  census: UrgiisCensus;
} | null = null;

/** Previous published state may cold-fallback. Active state must remain intact:
 * it can already have contributed carried donors to this run's checkpoint. */
export function resumeUrgiisCensus(
  cursor: Pick<UrgiisCursor, "startedAt" | "asOf" | "statePath" | "stateHash">,
  tenants: readonly UrgiisTenant[],
  now: number,
  history: UrgiisCensusHistory,
) {
  return Effect.gen(function* () {
    let census = UrgiisCensus.empty();
    // The accepted census this run starts from, or null for a cold start.
    let seed: { path: string; stateHash: string } | null = null;
    // Set when the starting census differs from the Blob at `seed`, so the
    // caller must store it with the first checkpoint.
    let changed = false;
    const warnings: string[] = [];
    // The fields a first chunk adds to its cursor; null once it has started.
    let begun: Pick<
      UrgiisCursor,
      "startedAt" | "runKind" | "asOf" | "statePath" | "stateHash"
    > | null = null;
    const load = <T>(path: string, read: (input: unknown) => T) =>
      Effect.tryPromise({
        try: async () => {
          if (!history.loadCensus && history.censusState === undefined)
            throw new Error("IIS census loader is unavailable");
          return read(
            history.censusState ?? (await history.loadCensus?.(path)),
          );
        },
        catch: (cause) => urgiisError("load accepted census", cause),
      });
    if (cursor.startedAt === null) {
      // The durable adapter supplies only an accepted, search-published cursor.
      const previous = yield* Effect.try({
        try: () =>
          history.previousCursor
            ? UrgiisCursor.acceptedCensus(history.previousCursor)
            : null,
        catch: (cause) => urgiisError("previous census", cause),
      }).pipe(Effect.either);
      if (previous._tag === "Right" && previous.right) {
        const { path, stateHash } = previous.right;
        const loaded = yield* load(path, (input) =>
          UrgiisCensus.seed(input, stateHash, tenants, now),
        ).pipe(Effect.either);
        if (loaded._tag === "Left")
          warnings.push(loaded.left.message + " Starting a full census.");
        else if (!loaded.right.census.tenants.length)
          warnings.push(
            "Previous IIS census matches no current tenant; starting a full census.",
          );
        else {
          census = loaded.right.census;
          seed = previous.right;
          const { dropped } = loaded.right;
          changed = dropped.length > 0;
          const kept = new Set(census.tenants.map((t) => t.code));
          const added = tenants.filter((t) => !kept.has(t.code));
          if (changed || added.length)
            warnings.push(
              `Kept the accepted census of ${[...kept].join(", ")}; reading ${added.map((t) => t.code).join(", ") || "no tenant"} in full (new, changed or not yet accepted) unless a captured census is reported below, and dropped ${dropped.join(", ") || "none"}.`,
            );
        }
      } else if (history.previousCursor) {
        warnings.push(
          "Previous IIS census is incompatible or incomplete; starting a full census.",
        );
      }
      for (const tenant of tenants) {
        const captured = (history.censusSeeds ?? URGIIS_CENSUS_SEEDS).get(
          tenant.code,
        );
        if (!captured) continue;
        const existing = census.tenants.find((t) => t.code === tenant.code);
        const loaded = yield* Effect.tryPromise({
          try: async () => {
            const { census: one } = UrgiisCensus.seed(
              await history.loadCensus?.(captured.path),
              captured.stateHash,
              [tenant],
              now,
            );
            if (!one.tenants.length)
              throw new Error("it does not match the tenant's qualification");
            return one.tenants;
          },
          catch: (cause) =>
            cause instanceof Error ? cause.message : String(cause),
        }).pipe(Effect.either);
        if (loaded._tag === "Left") {
          warnings.push(
            `${tenant.code}'s captured census was refused (${loaded.left}); ${existing ? "keeping its accepted census" : "reading this tenant in full"}.`,
          );
          continue;
        }
        // A run that blocks this tenant saves the seed as its entry, so a newer
        // capture must still replace it.
        const [entry] = loaded.right;
        if (!entry || (existing && existing.acceptedAt >= entry.acceptedAt))
          continue;
        census = {
          ...census,
          tenants: [...census.tenants.filter((t) => t !== existing), entry],
        };
        changed = true;
        warnings.push(`${tenant.code} starts from its captured census.`);
      }
      begun = {
        startedAt: now,
        runKind: urgiisRunKind(census, tenants, now),
        asOf: now,
        statePath: seed?.path ?? null,
        stateHash: census.tenants.length ? urgiisFingerprint(census) : null,
      };
    } else if (cursor.stateHash) {
      const { stateHash } = cursor;
      if (
        lastResumed?.stateHash !== stateHash ||
        lastResumed.tenants !== tenants
      )
        lastResumed = {
          stateHash,
          tenants,
          census: yield* load(cursor.statePath ?? "", (input) => {
            const state = UrgiisCensus.parse(input, tenants, now);
            if (urgiisFingerprint(state) !== stateHash)
              throw new Error("IIS census checksum changed");
            return state;
          }),
        };
      census = lastResumed.census;
    }
    if (cursor.asOf !== null && now < cursor.asOf)
      return yield* Effect.fail(
        urgiisError(
          "census clock",
          "Run time moved backwards; restart this run",
        ),
      );
    return { begun, census, seed, changed, warnings };
  });
}
