import { createHash } from "node:crypto";
import { Duration, Effect, Either } from "effect";
import { Config } from "./context";
import { DocumentTransport } from "./document-transport";
import {
  PROVIDER_CHUNK_WALL_LIMIT,
  ProviderChunkClock,
} from "./provider-chunk-clock";
import type { ConnectorChunkResult } from "./connector-chunk";
import { ingestionValidation } from "./ingestion-validation";
import { SourceValidationPolicy } from "./source-validation";
import type { CanonicalVehicle } from "./types";
import {
  VANDERHAAGS_CATALOG_PATH,
  VANDERHAAGS_PAGE_SIZE,
  parseVanderHaagsPage,
  parseVanderHaagsDetail,
  vanderHaagsCatalogHash,
  type VanderHaagsDonor,
} from "./vanderhaags-catalog";
import {
  decodeVanderHaagsDonor,
  VANDERHAAGS_MAX_CATALOG_RESYNCS,
  VanderHaagsCursor,
  VanderHaagsCursorSchema,
} from "./vanderhaags-cursor";
import {
  acquireVanderHaagsSession,
  type VanderHaagsPageSource,
} from "./vanderhaags-browser-session";
import { transformVanderHaagsDonor } from "./vanderhaags-transform";
import { VANDERHAAGS_YARDS, type VanderHaagsYard } from "./vanderhaags-yards";
import type { Yard } from "~/lib/yard";

import {
  carryVanderHaagsDetail,
  planVanderHaagsReverification,
  vanderHaagsDetailEvidence,
  VANDERHAAGS_CENSUS_CONTRACT,
  VANDERHAAGS_DAY_MS,
  VanderHaagsCensus,
  type VanderHaagsEvidence,
} from "./vanderhaags-census";

interface Options<E, R> {
  /** Only the previous accepted, search-published terminal checkpoint. */
  previousCursor?: unknown;
  yards?: readonly VanderHaagsYard[];
  now?: () => number;
  startCursor?: VanderHaagsCursor;
  /** Detail requests per checkpoint, not concurrent requests. */
  maxPages?: number;
  onBatch: (vehicles: CanonicalVehicle[]) => Effect.Effect<void, E, R>;
  onYards?: (yards: Yard[]) => Effect.Effect<void, E, R>;
}
export type VanderHaagsStreamResult = ConnectorChunkResult<
  "vanderhaags",
  VanderHaagsCursor
>;

const empty: VanderHaagsStreamResult = {
  source: "vanderhaags",
  status: "complete",
  cursor: { source: "vanderhaags", phase: "complete" },
  count: 0,
  pagesProcessed: 0,
  errors: [],
  warnings: [],
  observedVins: [],
  accounting: {
    recordsProcessed: 0,
    recordsExcluded: 0,
    recordsRejected: 0,
    duplicateVehicles: 0,
  },
};

/** Worst-case duration for one in-page detail fetch (1.6 s pacing + 30 s fetch timeout). */
const VANDERHAAGS_DETAIL_MS = 1_600 + 30_000;
/** Remaining work headroom required before starting another detail fetch inside
 * the 4-minute hard deadline (~180 s soft budget so slow chunks pause with
 * validated detail progress instead of timing out at 240 s). */
const VANDERHAAGS_WORK_RESERVE_MS = 60_000;

function validate<T>(body: () => T) {
  return ingestionValidation({
    try: body,
    catch: (cause) =>
      cause instanceof Error ? cause : new Error(String(cause)),
  });
}

function validateSnapshotForYards(
  donors: readonly VanderHaagsDonor[],
  yards: readonly VanderHaagsYard[],
) {
  const allowedYards = new Set<string>(yards.map((y) => y.catalogLabel));
  if (
    donors.some((d) => !allowedYards.has(d.yard)) ||
    new Set(donors.map((d) => d.id)).size !== donors.length
  )
    throw new Error(
      "Vander Haags catalog snapshot contains unknown yards or repeated donor IDs",
    );
  for (const yard of yards) {
    const local = donors.filter((d) => d.yard === yard.catalogLabel);
    if (
      local.length < yard.minimumInventory ||
      new Set(local.map((d) => d.stock)).size !== local.length
    )
      throw new Error(
        `Vander Haags ${yard.yard.city} census fell below ${yard.minimumInventory} donors or repeated stock identities`,
      );
  }
}

function pruneEntriesForSnapshot(
  entries: Map<string, VanderHaagsEvidence>,
  donors: readonly VanderHaagsDonor[],
) {
  const identityByPath = new Map(
    donors.map((d) => [d.path, vanderHaagsCatalogHash([d])]),
  );
  for (const [path, entry] of entries) {
    if (identityByPath.get(path) !== entry.identity) entries.delete(path);
  }
}

function validateProcessedPrefix(
  donors: readonly VanderHaagsDonor[],
  offset: number,
  entries: ReadonlyMap<string, VanderHaagsEvidence>,
  scheduled: ReadonlySet<string>,
  reverificationDay: number,
  startedAt: number,
): Set<string> {
  const seen = new Set<string>();
  for (const donor of donors.slice(0, offset)) {
    const evidence = carryVanderHaagsDetail(
      donor,
      entries.get(donor.path),
      startedAt,
    );
    if (
      !evidence ||
      (scheduled.has(donor.path) &&
        Math.floor(evidence.readAt / VANDERHAAGS_DAY_MS) < reverificationDay)
    )
      throw new Error(
        "Vander Haags checkpoint lost processed detail evidence; restart enumeration",
      );
    const result = transformVanderHaagsDonor(
      donor,
      new Map(evidence.fields),
      evidence.availability,
    );
    const vin = result.status === "available" ? result.vehicle.vin : result.vin;
    if (vin && seen.has(vin))
      throw new Error(
        "Vander Haags returned a repeated VIN across donor IDs: " + donor.id,
      );
    if (vin) seen.add(vin);
  }
  return seen;
}

function validateCompleteCensus(
  donors: readonly VanderHaagsDonor[],
  entries: ReadonlyMap<string, VanderHaagsEvidence>,
  yards: readonly VanderHaagsYard[],
  scheduled: ReadonlySet<string>,
  reverificationDay: number,
  startedAt: number,
) {
  const seen = new Set<string>();
  const vehicles: CanonicalVehicle[] = [];
  const observedVins: string[] = [];
  let rejected = 0;
  for (const donor of donors) {
    const evidence = carryVanderHaagsDetail(
      donor,
      entries.get(donor.path),
      startedAt,
    );
    if (
      !evidence ||
      (scheduled.has(donor.path) &&
        Math.floor(evidence.readAt / VANDERHAAGS_DAY_MS) < reverificationDay)
    )
      throw new Error("Vander Haags census lost a donor detail");
    const result = transformVanderHaagsDonor(
      donor,
      new Map(evidence.fields),
      evidence.availability,
    );
    const vin = result.status === "available" ? result.vehicle.vin : result.vin;
    if (vin && seen.has(vin))
      throw new Error(
        "Vander Haags returned a repeated VIN across donor IDs: " + donor.id,
      );
    if (vin) seen.add(vin);
    if (result.status === "available") vehicles.push(result.vehicle);
    else {
      rejected++;
      if (result.vin) observedVins.push(result.vin);
    }
  }
  if (rejected / donors.length > SourceValidationPolicy.maximumRejectionRatio)
    throw new Error("Vander Haags exceeded the 10% rejected donor limit");
  for (const yard of yards) {
    const count = vehicles.filter(
      (v) => v.locationCode === yard.yard.code,
    ).length;
    if (count < yard.minimumInventory)
      throw new Error(
        `Vander Haags ${yard.yard.city} accepted ${count} donors, below its floor ${yard.minimumInventory}; prior inventory is preserved`,
      );
    const local = donors.filter((d) => d.yard === yard.catalogLabel).length;
    if ((local - count) / local > SourceValidationPolicy.maximumRejectionRatio)
      throw new Error(
        `Vander Haags ${yard.yard.city} exceeded the 10% rejected donor limit`,
      );
  }
  return { vehicles, observedVins, rejected };
}

function catalog<E>(
  source: VanderHaagsPageSource<E>,
  yards: readonly VanderHaagsYard[],
) {
  return Effect.gen(function* () {
    const first = yield* source.fetchPage(VANDERHAAGS_CATALOG_PATH);
    const parsed = yield* validate(() => parseVanderHaagsPage(first, 1));
    const donors: VanderHaagsDonor[] = [...parsed.donors];
    const pages = Math.ceil(parsed.total / VANDERHAAGS_PAGE_SIZE);
    for (let page = 2; page <= pages; page++) {
      const html = yield* source.fetchPage(
        VANDERHAAGS_CATALOG_PATH +
          "&page=" +
          page +
          "&recordcount=" +
          parsed.total +
          "&paged=true",
      );
      const next = yield* validate(() => parseVanderHaagsPage(html, page));
      if (next.total !== parsed.total)
        return yield* Effect.fail(
          new Error("Vander Haags catalog count changed during enumeration"),
        );
      donors.push(...next.donors);
    }
    if (
      donors.length !== parsed.total ||
      new Set(donors.map((d) => d.id)).size !== donors.length
    )
      return yield* Effect.fail(
        new Error(
          "Vander Haags catalog does not reconcile to unique donor IDs",
        ),
      );
    const selected = donors.filter((d) =>
      yards.some((y) => y.catalogLabel === d.yard),
    );
    yield* validate(() => validateSnapshotForYards(selected, yards));
    return { donors: selected, hash: vanderHaagsCatalogHash(donors) };
  });
}

export function streamVanderHaagsInventoryFromSource<E, R, FetchError>(
  options: Options<E, R>,
  source: VanderHaagsPageSource<FetchError>,
) {
  return Effect.gen(function* () {
    const decoded = VanderHaagsCursorSchema.safeParse(
      options.startCursor ?? VanderHaagsCursor.initial,
    );
    const budget = options.maxPages ?? 12;
    if (
      !decoded.success ||
      !Number.isSafeInteger(budget) ||
      budget < 1 ||
      budget > 24
    )
      return yield* Effect.fail(
        new Error(
          "Invalid Vander Haags checkpoint or detail budget; restart with 1-24 details per checkpoint",
        ),
      );
    const cursor = decoded.data;
    if (cursor.phase === "complete") return { ...empty, cursor };
    const yards = options.yards ?? VANDERHAAGS_YARDS;
    const now = options.now ?? Date.now;
    const startedAt =
      cursor.phase === "details" ? cursor.census.startedAt : now();
    const scope = createHash("sha256")
      .update(JSON.stringify(yards))
      .digest("hex");
    const previous = VanderHaagsCursorSchema.safeParse(options.previousCursor);
    const compatible =
      previous.success &&
      previous.data.phase === "complete" &&
      previous.data.census?.scope === scope &&
      previous.data.census.startedAt <= startedAt
        ? previous.data.census
        : undefined;
    const warnings: string[] = [];
    if (cursor.phase === "start" && options.previousCursor && !compatible)
      warnings.push(
        "Previous Vander Haags census is incompatible; reading every detail.",
      );
    const census: VanderHaagsCensus =
      cursor.phase === "details"
        ? cursor.census
        : VanderHaagsCensus.checkpoint({
            contract: VANDERHAAGS_CENSUS_CONTRACT,
            scope,
            startedAt,
            reverification:
              compatible?.reverification.day ===
              Math.floor(startedAt / VANDERHAAGS_DAY_MS)
                ? compatible.reverification
                : {
                    day: Math.floor(startedAt / VANDERHAAGS_DAY_MS),
                    paths: [],
                  },
            entries: compatible?.entries ?? [],
          });
    const checkAge = () => {
      if (
        census.scope !== scope ||
        startedAt > now() ||
        Math.floor(now() / VANDERHAAGS_DAY_MS) !==
          Math.floor(startedAt / VANDERHAAGS_DAY_MS) ||
        now() - startedAt >= VANDERHAAGS_DAY_MS - 4 * 60 * 1000
      )
        throw new Error(
          "Vander Haags census contract changed, UTC day changed or its one-day deadline expired; restart enumeration. Previous inventory is preserved.",
        );
    };
    yield* validate(checkAge);

    let snapshot: { donors: VanderHaagsDonor[]; hash: string };
    let resyncs: number;
    let end: number;
    if (cursor.phase === "start") {
      snapshot = yield* catalog(source, yards);
      resyncs = 0;
      end = 0;
    } else {
      const restoredDonors = cursor.donors.map(decodeVanderHaagsDonor);
      yield* validate(() => validateSnapshotForYards(restoredDonors, yards));
      snapshot = { donors: restoredDonors, hash: cursor.catalogHash };
      resyncs = cursor.resyncs;
      end = cursor.offset;
    }

    const entries = new Map(census.entries.map((entry) => [entry.path, entry]));
    // Removed or identity-changed catalog entries never enter the terminal census.
    pruneEntriesForSnapshot(entries, snapshot.donors);

    // Plan daily re-verification once at opening; resumed details chunks keep
    // that exact reservation so mid-crawl resync index shifts never churn it.
    const reverification =
      cursor.phase === "start"
        ? planVanderHaagsReverification(
            snapshot.donors,
            entries,
            census.reverification,
            startedAt,
          )
        : census.reverification;
    const scheduled = new Set(reverification.paths);

    let seen =
      cursor.phase === "details"
        ? yield* validate(() =>
            validateProcessedPrefix(
              snapshot.donors,
              end,
              entries,
              scheduled,
              reverification.day,
              startedAt,
            ),
          )
        : new Set<string>();

    let detailRequests = 0;
    let complete = false;
    let reconciledInChunk = false;

    while (!complete) {
      let pausedForBudgetOrClock = false;
      for (let index = end; index < snapshot.donors.length; index++) {
        const donor = snapshot.donors[index];
        if (!donor) break;
        yield* validate(checkAge);
        let evidence = carryVanderHaagsDetail(
          donor,
          entries.get(donor.path),
          startedAt,
        );
        if (
          evidence &&
          scheduled.has(donor.path) &&
          Math.floor(evidence.readAt / VANDERHAAGS_DAY_MS) < reverification.day
        )
          evidence = undefined;
        if (!evidence) {
          if (detailRequests >= budget) {
            pausedForBudgetOrClock = true;
            break;
          }
          if (
            detailRequests > 0 &&
            (!(yield* ProviderChunkClock.fits(VANDERHAAGS_DETAIL_MS)) ||
              !(yield* ProviderChunkClock.workFits(
                VANDERHAAGS_WORK_RESERVE_MS,
              )))
          ) {
            pausedForBudgetOrClock = true;
            break;
          }
          const fetched = yield* source
            .fetchPage(donor.path)
            .pipe(Effect.either);
          if (Either.isLeft(fetched)) {
            if (
              detailRequests > 0 &&
              ProviderChunkClock.isDeferral(fetched.left)
            ) {
              pausedForBudgetOrClock = true;
              break;
            }
            return yield* Effect.fail(fetched.left);
          }
          const html = fetched.right;
          const detail = yield* validate(() =>
            parseVanderHaagsDetail(html, donor),
          );
          evidence = vanderHaagsDetailEvidence(
            donor,
            detail.fields,
            startedAt,
            detail.availability,
          );
          entries.set(donor.path, evidence);
          detailRequests++;
        }
        const result = transformVanderHaagsDonor(
          donor,
          new Map(evidence.fields),
          evidence.availability,
        );
        end++;
        const vin =
          result.status === "available" ? result.vehicle.vin : result.vin;
        if (vin && seen.has(vin))
          return yield* Effect.fail(
            new Error(
              "Vander Haags returned a repeated VIN across donor IDs: " +
                donor.id,
            ),
          );
        if (vin) seen.add(vin);
      }

      if (pausedForBudgetOrClock) break;

      if (
        detailRequests > 0 &&
        (!(yield* ProviderChunkClock.fits(VANDERHAAGS_DETAIL_MS)) ||
          !(yield* ProviderChunkClock.workFits(VANDERHAAGS_WORK_RESERVE_MS)))
      )
        break;

      // A fresh complete enumeration fences removal reconciliation.
      const closingResult = yield* catalog(source, yards).pipe(Effect.either);
      if (Either.isLeft(closingResult)) {
        if (
          detailRequests > 0 &&
          ProviderChunkClock.isDeferral(closingResult.left)
        )
          break;
        return yield* Effect.fail(closingResult.left);
      }
      const closing = closingResult.right;
      if (closing.hash === snapshot.hash) {
        complete = true;
        break;
      }

      if (resyncs >= VANDERHAAGS_MAX_CATALOG_RESYNCS)
        return yield* Effect.fail(
          new Error(
            `Vander Haags catalog kept changing across ${VANDERHAAGS_MAX_CATALOG_RESYNCS} resync rounds before completion; restart enumeration. Previous inventory is preserved.`,
          ),
        );

      resyncs++;
      snapshot = closing;
      pruneEntriesForSnapshot(entries, snapshot.donors);
      seen = new Set<string>();
      end = 0;
      if (!reconciledInChunk) {
        reconciledInChunk = true;
        warnings.push(
          "Vander Haags catalog changed before completion; kept unchanged donor details and reconciled against the live catalog.",
        );
      }
    }

    yield* validate(checkAge);
    const nextCensus = yield* validate(() =>
      VanderHaagsCensus.checkpoint({
        ...census,
        reverification,
        entries: [...entries.values()],
      }),
    );

    if (!complete) {
      const nextCursor = yield* validate(() =>
        VanderHaagsCursor.details({
          catalogHash: snapshot.hash,
          donors: snapshot.donors,
          offset: end,
          resyncs,
          census: nextCensus,
        }),
      );
      return {
        ...empty,
        status: "paused",
        cursor: nextCursor,
        count: 0,
        pagesProcessed: detailRequests,
        observedVins: [],
        warnings,
        accounting: {
          recordsProcessed: 0,
          recordsExcluded: 0,
          recordsRejected: 0,
          duplicateVehicles: 0,
        },
      } satisfies VanderHaagsStreamResult;
    }

    const final = yield* validate(() =>
      validateCompleteCensus(
        snapshot.donors,
        entries,
        yards,
        scheduled,
        reverification.day,
        startedAt,
      ),
    );
    if (options.onYards) yield* options.onYards(yards.map((y) => y.yard));
    if (final.vehicles.length) yield* options.onBatch(final.vehicles);
    return {
      ...empty,
      status: "complete",
      cursor: { source: "vanderhaags", phase: "complete", census: nextCensus },
      count: final.vehicles.length,
      pagesProcessed: detailRequests,
      observedVins: final.observedVins,
      warnings: [
        ...warnings,
        ...(final.rejected
          ? [
              "Vander Haags rejected " +
                final.rejected +
                " donors without usable identity, description or available quantity; valid VINs supply presence evidence only.",
            ]
          : []),
      ],
      accounting: {
        recordsProcessed: snapshot.donors.length,
        recordsExcluded: 0,
        recordsRejected: final.rejected,
        duplicateVehicles: 0,
      },
    } satisfies VanderHaagsStreamResult;
  });
}

export function streamVanderHaagsInventory<E, R>(options: Options<E, R>) {
  if (options.startCursor?.phase === "complete")
    return validate(() => ({
      ...empty,
      cursor: VanderHaagsCursorSchema.parse(options.startCursor),
    }));
  return Effect.scoped(
    Effect.gen(function* () {
      const config = yield* Config;
      const source = yield* acquireVanderHaagsSession(
        DocumentTransport.sourceBrowsers("vanderhaags", config),
      );
      return yield* streamVanderHaagsInventoryFromSource(options, source);
    }),
  ).pipe(
    // Waiting for the session lease is not provider work.
    ProviderChunkClock.deadline({
      duration: PROVIDER_CHUNK_WALL_LIMIT,
      onTimeout: () =>
        new Error(
          `Vander Haags checkpoint exceeded ${Duration.format(PROVIDER_CHUNK_WALL_LIMIT)}`,
        ),
    }),
    Effect.mapError((cause) =>
      // A busy session lease or plan defers the chunk instead.
      ProviderChunkClock.isDeferral(cause)
        ? cause
        : new Error(
            "Vander Haags ingestion failed: " +
              String(cause) +
              ". Reconciliation is blocked and previous inventory is preserved. Inspect the native catalog, then restart enumeration.",
          ),
    ),
  );
}
