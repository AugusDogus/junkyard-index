import { CONTAINER_CHUNK_WALL_LIMIT_MS } from "@junkyard-index/inventory/chunk-limits";
import type { BoatReader } from "./boat-reader";
import { Clock, Effect, FiberRef, Option } from "effect";
import { UrgiisCensus } from "./urgiis-census";
import { resumeUrgiisCensus } from "./urgiis-census-session";
import {
  readUrgiisPage,
  urgiisBoatReadBudget,
  urgiisError,
  urgiisInitialOpeningRead,
  type UrgiisBoatReadBudget,
} from "./urgiis-client";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import {
  URGIIS_BOAT_CIRCUIT_BREAKER_THRESHOLD,
  UrgiisStreamResult,
  boatCircuitBreakerReason,
  boatCircuitBreakerTrip,
  boundary,
  consecutiveBoatInitialFailures,
  crawlUrgiisTenants,
  hasAnyBoatYardOpened,
  urgiisTenantSnapshot,
  urgiisChunkTimeout,
  type UrgiisOptions,
} from "./urgiis-connector";
import { URGIIS_MAX_REQUESTS, type UrgiisCursor } from "./urgiis-cursor";
import {
  PROVIDER_CHUNK_WALL_LIMIT,
  ProviderChunkClock,
  type ProviderChunkDeferral,
} from "./provider-chunk-clock";
import { URGIIS_MAX_CHUNK_PAGES, UrgiisRunCursor } from "./urgiis-run-cursor";
import {
  URGIIS_ACTIVE_BOAT_TENANTS,
  URGIIS_ACTIVE_TENANTS,
  URGIIS_MAX_CHECKPOINT_ACTIVE_TENANTS,
  UrgiisTenant,
} from "./urgiis-tenant";
import { urgiisFingerprint } from "./urgiis-traversal";

export type UrgiisRunResult = UrgiisStreamResult<UrgiisRunCursor>;

/** The Worker drops a chunk four minutes after sending it, with every tenant's
 * pages, and that includes loading the checkpoint before the first page and
 * saving it after the last. Measured from the request's arrival, a tenant starts
 * another page only before `URGIIS_LAST_PAGE_START_MS` (90 s), and each page,
 * retries included, ends by `URGIIS_LAST_PAGE_END_MS` (160 s), leaving
 * `URGIIS_PAGE_END_HEADROOM_MS` (20 s) below the outer 180 s
 * `PROVIDER_CHUNK_WALL_LIMIT` so post-request pacing pauses (up to 8 s in
 * `urgiis-configuration.ts`) and checkpoint assembly always finish cleanly
 * (docs/runbooks/urgiis-ingestion.md, "Yards in parallel"). */
export const URGIIS_LAST_PAGE_START_MS = 90_000;
export const URGIIS_PAGE_END_HEADROOM_MS = 20_000;
export const URGIIS_LAST_PAGE_END_MS =
  CONTAINER_CHUNK_WALL_LIMIT_MS - URGIIS_PAGE_END_HEADROOM_MS;
/** Extra chunk-budget headroom beyond a Boat tenant's `requestTimeoutMs`
 * required before starting an unstarted Boat yard in the current chunk, so it
 * is never cut off mid-challenge by `URGIIS_LAST_PAGE_END_MS` and misclassified
 * as a Boat timeout. */
export const URGIIS_BOAT_OPEN_BUFFER_MS = 5_000;

/**
 * One chunk of a run over every tenant. Its active tenants each crawl one
 * `crawlUrgiisTenants` chunk side by side, `maxPages` pages each, and their
 * results merge into one checkpoint. A tenant that is blocked, cooling down or
 * without a host turn never holds back another. A chunk then hands over at most
 * one finished tenant's inventory, the next in tenant order, rebuilt from its
 * accepted evidence.
 */
export function streamUrgiisRun<E, R>(
  options: UrgiisOptions<E, R> & {
    /** When this chunk's request arrived, in epoch ms. Defaults to now. */
    requestedAt?: number;
    /** Override for concurrent Boat tenants scheduled in this chunk (defaults
     * to `URGIIS_ACTIVE_BOAT_TENANTS`). */
    activeBoatTenants?: number;
  },
) {
  return Effect.gen(function* () {
    const requestedAt = options.requestedAt ?? (yield* Clock.currentTimeMillis);
    const activeBoatLimit =
      options.activeBoatTenants ?? URGIIS_ACTIVE_BOAT_TENANTS;
    const tenants = options.tenants ?? URGIIS_TENANTS;
    const budget = options.maxPages ?? 3;
    if (
      !Number.isSafeInteger(budget) ||
      budget < 1 ||
      budget > URGIIS_MAX_CHUNK_PAGES
    )
      return yield* Effect.fail(
        urgiisError(
          "chunk budget",
          `Use 1 to ${URGIIS_MAX_CHUNK_PAGES} native pages per tenant`,
        ),
      );
    const cursor = yield* boundary("checkpoint", () =>
      UrgiisRunCursor.parse(
        options.startCursor ?? UrgiisRunCursor.initial(tenants),
        tenants,
      ),
    );
    if (cursor.phase === "complete")
      return UrgiisStreamResult.empty<UrgiisRunCursor>(cursor, "complete");
    const wallNow = options.now ?? Date.now();
    const resumed = yield* resumeUrgiisCensus(
      cursor,
      tenants,
      wallNow,
      options,
    );
    const { begun } = resumed;
    const run = begun ? { ...cursor, ...begun } : cursor;
    const scheduledTenants = UrgiisTenant.scheduleOrder(tenants, run.startedAt);
    const doneCodes = run.completed.map((c) => c.code);
    const doneSet = new Set(doneCodes);
    const coolingSet = new Set(
      run.active.flatMap(({ code, cursor: own }) =>
        own.retryAt !== undefined && wallNow < own.retryAt ? [code] : [],
      ),
    );
    const startedActive = run.active.flatMap(({ code }) => {
      if (doneSet.has(code)) return [];
      const found = tenants.find((t) => t.code === code);
      return found ? [found] : [];
    });
    const startedRunnable = startedActive.filter(
      (t) => !coolingSet.has(t.code),
    );
    const startedCodes = new Set(startedActive.map((t) => t.code));
    const nextActive = UrgiisTenant.active(
      tenants,
      doneCodes,
      run.startedAt,
      [...coolingSet],
      activeBoatLimit,
    );
    const activeLimit =
      (startedRunnable[0] ?? nextActive[0])?.transport === "boat"
        ? activeBoatLimit
        : URGIIS_ACTIVE_TENANTS;
    const runnableSlots = Math.min(
      activeLimit,
      Math.max(0, URGIIS_MAX_CHECKPOINT_ACTIVE_TENANTS - coolingSet.size),
    );
    const staleBoats = UrgiisTenant.staleBoats(
      scheduledTenants,
      new Map(resumed.census.tenants.map((t) => [t.code, t.acceptedAt])),
      run.startedAt,
    );
    const runnableCodes = new Set(
      UrgiisTenant.active(
        tenants,
        doneCodes,
        run.startedAt,
        [...coolingSet],
        URGIIS_MAX_CHECKPOINT_ACTIVE_TENANTS,
      ).flatMap(({ code }) => (coolingSet.has(code) ? [] : [code])),
    );
    // Challenged tenants that missed a night are read before the others open.
    const staleReading = staleBoats
      .filter(({ code }) => runnableCodes.has(code))
      .slice(0, activeBoatLimit)
      .filter(
        ({ code }, i) =>
          startedCodes.has(code) ||
          run.active.length + i < URGIIS_MAX_CHECKPOINT_ACTIVE_TENANTS,
      );
    const reading = staleReading.length
      ? staleReading
      : [
          ...startedRunnable,
          ...nextActive.filter((t) => !startedCodes.has(t.code)),
        ].slice(0, runnableSlots);
    if (
      reading.length &&
      (run.requests >= URGIIS_MAX_REQUESTS ||
        run.bytes > 8 * 1024 * 1024 * 1024 - 4 * 1024 * 1024)
    )
      return yield* Effect.fail(
        urgiisError(
          "whole-run budget",
          "Native graph incomplete at request/body limit",
        ),
      );
    const canStartBoat = (tenant: UrgiisTenant, elapsedMs: number) =>
      elapsedMs <= 0 ||
      URGIIS_LAST_PAGE_END_MS - elapsedMs >=
        tenant.requestTimeoutMs + URGIIS_BOAT_OPEN_BUFFER_MS;
    /** `options.readPage` for one tenant, within the chunk's page limits. A
     * page that would start or end too late moves to the next chunk, where it
     * goes first. A first page that ends too late is a failed read, which the
     * crawl counts and gives up on as usual. */
    const pageReader = (start: UrgiisCursor): typeof options.readPage => {
      let pages = 0;
      return (url, tenant) =>
        Effect.gen(function* () {
          const elapsed = (yield* Clock.currentTimeMillis) - requestedAt;
          const first = pages++ === 0;
          const nextChunk = Effect.flip(
            ProviderChunkClock.deferred(tenant.origin, "allowance"),
          );
          if (!first && elapsed > URGIIS_LAST_PAGE_START_MS)
            return yield* nextChunk;
          const openingOverride = yield* FiberRef.get(urgiisInitialOpeningRead);
          const isOpeningInitial =
            openingOverride ??
            (start.phase === "opening" &&
              start.entries.length === 0 &&
              url === tenant.origin + tenant.ownerPath);
          const boatBudget: UrgiisBoatReadBudget = {
            phase: "unmanaged",
            canStartOpeningRead: (t) =>
              Effect.map(Clock.currentTimeMillis, (nowMs) =>
                canStartBoat(t, nowMs - requestedAt),
              ),
          };
          const read = yield* options
            .readPage(url, tenant)
            .pipe(
              Effect.locally(urgiisBoatReadBudget, boatBudget),
              Effect.timeoutOption(
                Math.max(0, URGIIS_LAST_PAGE_END_MS - elapsed),
              ),
            );
          if (Option.isSome(read)) return read.value;
          if (!first || boatBudget.phase === "queued") return yield* nextChunk;
          const base = urgiisError(
            "request/body " + url,
            "The page and its retries did not finish within this chunk",
          );
          return yield* Effect.fail(
            tenant.transport === "boat" &&
              isOpeningInitial &&
              boatBudget.phase !== "before-read"
              ? { ...base, kind: "boat-timeout" as const }
              : base,
          );
        });
    };
    const evidence = (tenant: UrgiisTenant): UrgiisCensus => ({
      version: 1,
      tenants: resumed.census.tenants.filter((t) => t.code === tenant.code),
    });
    const prepared = yield* Effect.forEach(reading, (tenant) =>
      Effect.gen(function* () {
        const start =
          run.active.find((a) => a.code === tenant.code)?.cursor ??
          (yield* boundary("begin " + tenant.code, () =>
            UrgiisRunCursor.begin(run, tenant),
          ));
        const coolingDown =
          start.retryAt !== undefined && wallNow < start.retryAt;
        const unstartedBoat =
          tenant.transport === "boat" &&
          start.phase !== "complete" &&
          start.entries.length === 0 &&
          !coolingDown;
        return { tenant, start, coolingDown, unstartedBoat };
      }),
    );
    const crawlPrepared = (
      item: (typeof prepared)[number],
      maxPagesOverride?: number,
    ) =>
      Effect.gen(function* () {
        const { tenant, start, coolingDown } = item;
        const waiting = { code: tenant.code, start, cursor: start };
        if (coolingDown) return { ...waiting, result: null, deferral: null };
        return yield* crawlUrgiisTenants(
          {
            ...options,
            ...(maxPagesOverride !== undefined
              ? { maxPages: maxPagesOverride }
              : {}),
            tenants: [tenant],
            // Handed over below, in tenant order.
            onBatch: () => Effect.void,
            onYards: undefined,
            readPage: pageReader(start),
            boundedPages: true,
          },
          start,
          evidence(tenant),
        ).pipe(
          Effect.map((result) => ({
            ...waiting,
            cursor: result.cursor,
            result,
            deferral: null,
          })),
          // This tenant keeps its checkpoint while the others go on.
          Effect.catchIf(
            (error): error is Extract<typeof error, ProviderChunkDeferral> =>
              ProviderChunkClock.isDeferral(error),
            (deferral) =>
              Effect.succeed({ ...waiting, result: null, deferral }),
          ),
        );
      });
    // Stale tenants always go first, so two that never open would trip the
    // breaker every night. Only the others' failures count towards it.
    const staleCodes = new Set(staleBoats.map((t) => t.code));
    const breakerTenants = scheduledTenants.filter(
      (t) => !staleCodes.has(t.code),
    );
    const boatOpenedBeforeFirst = hasAnyBoatYardOpened(
      run.completed,
      run.active,
      scheduledTenants,
    );
    const priorBoatStreak = consecutiveBoatInitialFailures(
      run.completed,
      run.active,
      breakerTenants,
    );
    const allowedInitialBoatProbes = boatOpenedBeforeFirst
      ? prepared.length
      : Math.max(
          0,
          URGIIS_BOAT_CIRCUIT_BREAKER_THRESHOLD - priorBoatStreak.length,
        );
    const elapsedBeforeFirst = (yield* Clock.currentTimeMillis) - requestedAt;
    const firstWave: (typeof prepared)[number][] = [];
    const heldBoatTenants: (typeof prepared)[number][] = [];
    let scheduledInitialBoatProbes = 0;
    for (const item of prepared) {
      if (item.unstartedBoat) {
        if (
          scheduledInitialBoatProbes < allowedInitialBoatProbes &&
          canStartBoat(item.tenant, elapsedBeforeFirst)
        ) {
          scheduledInitialBoatProbes++;
          firstWave.push(item);
        } else {
          heldBoatTenants.push(item);
        }
      } else {
        firstWave.push(item);
      }
    }
    const finishedNext = (
      done: UrgiisRunCursor["completed"],
      emitted: number,
    ) => done.find((c) => c.code === tenants[emitted]?.code);
    if (
      firstWave.length === 0 &&
      heldBoatTenants.length > 0 &&
      !finishedNext(run.completed, run.emitted)
    ) {
      const firstHeld = heldBoatTenants[0];
      if (firstHeld) {
        return yield* Effect.flip(
          ProviderChunkClock.deferred(firstHeld.tenant.origin, "allowance"),
        );
      }
    }
    // When other Boat yards are waiting on the initial circuit-breaker probe,
    // read just the opening page in wave 1 so wave 2 unlocks the rest of the
    // browser's tabs in the same chunk instead of idling behind 10 probe pages.
    const probeOnly = !boatOpenedBeforeFirst && heldBoatTenants.length > 0;
    const firstCrawled = yield* Effect.forEach(
      firstWave,
      (item) =>
        crawlPrepared(item, probeOnly && item.unstartedBoat ? 1 : undefined),
      { concurrency: "unbounded" },
    );
    const activeAfterFirst = [
      ...run.active.filter(
        (existing) => !firstCrawled.some((c) => c.code === existing.code),
      ),
      ...firstCrawled.flatMap(({ code, cursor: own }) =>
        own.phase === "complete" ? [] : [{ code, cursor: own }],
      ),
    ];
    const completedAfterFirst = [
      ...run.completed,
      ...firstCrawled.flatMap(({ cursor: own }) => own.completed),
    ];
    const boatOpenedAfterFirst = hasAnyBoatYardOpened(
      completedAfterFirst,
      activeAfterFirst,
      scheduledTenants,
    );
    const postFirstStreak = consecutiveBoatInitialFailures(
      completedAfterFirst,
      activeAfterFirst,
      breakerTenants,
    );
    const unstartedActiveBoatCount = activeAfterFirst.filter(
      ({ code, cursor: own }) => {
        const tenant = tenants.find((t) => t.code === code);
        return (
          tenant?.transport === "boat" &&
          own.phase === "opening" &&
          own.entries.length === 0
        );
      },
    ).length;
    const secondWaveAllowed = boatOpenedAfterFirst
      ? heldBoatTenants.length
      : Math.max(
          0,
          URGIIS_BOAT_CIRCUIT_BREAKER_THRESHOLD -
            postFirstStreak.length -
            unstartedActiveBoatCount,
        );
    const elapsedAfterFirst = (yield* Clock.currentTimeMillis) - requestedAt;
    const secondWave =
      heldBoatTenants.length > 0 &&
      secondWaveAllowed > 0 &&
      firstCrawled.some((c) => c.result !== null) &&
      elapsedAfterFirst <= URGIIS_LAST_PAGE_START_MS
        ? heldBoatTenants
            .filter((item) => canStartBoat(item.tenant, elapsedAfterFirst))
            .slice(0, secondWaveAllowed)
        : [];
    const secondCrawled = secondWave.length
      ? yield* Effect.forEach(secondWave, (item) => crawlPrepared(item), {
          concurrency: "unbounded",
        })
      : [];
    const crawled = [...firstCrawled, ...secondCrawled];
    const results = crawled.flatMap(({ result }) => result ?? []);
    const [deferral] = crawled.flatMap((c) => c.deferral ?? []);
    // Nothing can advance, so the whole chunk waits and retries this cursor.
    if (
      !results.length &&
      deferral &&
      !finishedNext(run.completed, run.emitted)
    )
      return yield* Effect.fail(deferral);

    const total = UrgiisStreamResult.empty<UrgiisRunCursor>(cursor, "paused");
    total.warnings.push(
      ...resumed.warnings,
      ...crawled.flatMap(({ code, deferral }) =>
        deferral ? [`${code}: ${deferral.message}`] : [],
      ),
    );
    let census = resumed.census;
    let stateChanged = resumed.changed;
    for (const result of results) {
      total.pagesProcessed += result.pagesProcessed;
      // Every tenant reports the run's own deadline.
      total.errors.push(
        ...result.errors.filter((error) => !total.errors.includes(error)),
      );
      total.warnings.push(...result.warnings);
      if (!result.checkpointState) continue;
      const updated = result.checkpointState.tenants;
      census = {
        version: 1,
        tenants: [
          ...census.tenants.filter(
            (t) => !updated.some((u) => u.code === t.code),
          ),
          ...updated,
        ],
      };
      stateChanged = true;
    }
    const crawledCodes = new Set(crawled.map((c) => c.code));
    let active = [
      ...run.active.filter((existing) => !crawledCodes.has(existing.code)),
      ...crawled.flatMap(({ code, cursor: own }) =>
        own.phase === "complete" ? [] : [{ code, cursor: own }],
      ),
    ];
    const completed = [
      ...run.completed,
      ...crawled.flatMap(({ cursor: own }) => own.completed),
    ];
    const trippedBoatBreaker = hasAnyBoatYardOpened(
      completed,
      active,
      scheduledTenants,
    )
      ? null
      : boatCircuitBreakerTrip(completed, active, breakerTenants);
    if (trippedBoatBreaker !== null) {
      const reason = boatCircuitBreakerReason(trippedBoatBreaker);
      const completedCodes = new Set(completed.map((c) => c.code));
      const advancedBoatCodes = new Set(
        active
          .filter(
            ({ cursor: own }) =>
              own.phase !== "complete" &&
              (own.phase !== "opening" || own.entries.length > 0),
          )
          .map(({ code }) => code),
      );
      const preservedBoatCodes = new Set<string>();
      for (const tenant of scheduledTenants) {
        if (
          tenant.transport !== "boat" ||
          completedCodes.has(tenant.code) ||
          advancedBoatCodes.has(tenant.code)
        )
          continue;
        completed.push({ code: tenant.code, blocked: reason });
        completedCodes.add(tenant.code);
        preservedBoatCodes.add(tenant.code);
        total.warnings.push(`${tenant.code}: ${reason}`);
      }
      if (preservedBoatCodes.size > 0) {
        active = active.filter(({ code }) => !preservedBoatCodes.has(code));
      }
    }
    const failed = results.some((result) => result.status === "failed");
    let emitted = run.emitted;
    let handedOver = false;
    while (!failed) {
      const tenant = tenants[emitted];
      const verdict = finishedNext(completed, emitted);
      if (!tenant || !verdict) break;
      if ("accepted" in verdict) {
        if (handedOver) break;
        const entries = census.tenants.find(
          (t) => t.code === tenant.code,
        )?.entries;
        const snapshot = yield* boundary("hand over " + tenant.code, () => {
          if (!entries) throw new Error("Its accepted census is missing");
          const snapshot = urgiisTenantSnapshot(tenant, entries);
          if (snapshot.vehicles.length !== verdict.accepted)
            throw new Error("Its accepted census no longer matches its count");
          return snapshot;
        });
        if (options.onYards)
          yield* options.onYards(
            UrgiisTenant.yards(tenant).map((y) => ({ ...y })),
          );
        yield* options.onBatch(snapshot.vehicles.map((v) => ({ ...v })));
        total.count = snapshot.vehicles.length;
        total.accounting = { ...snapshot.accounting };
        total.observedVins.push(...snapshot.observedVins);
        handedOver = true;
      }
      emitted++;
    }
    // The run sleeps only when it has nothing to do: every active tenant is
    // cooling down, no finished one frees a place and none waits to be handed
    // over.
    const waits = active.flatMap(({ cursor: own }) =>
      own.retryAt !== undefined && own.retryAt > wallNow ? [own.retryAt] : [],
    );
    const coolingAfter = new Set(
      active.flatMap(({ code, cursor: own }) =>
        own.retryAt !== undefined && own.retryAt > wallNow ? [code] : [],
      ),
    );
    const completedCodesAfter = completed.map((c) => c.code);
    const hasRunnableWork =
      active.length < URGIIS_MAX_CHECKPOINT_ACTIVE_TENANTS
        ? UrgiisTenant.active(
            tenants,
            completedCodesAfter,
            run.startedAt,
            [...coolingAfter],
            activeBoatLimit,
          ).some((t) => !coolingAfter.has(t.code))
        : active.some(({ code }) => !coolingAfter.has(code));
    const idle =
      !finishedNext(completed, emitted) && waits.length > 0 && !hasRunnableWork;
    const spent = (key: "requests" | "bytes") =>
      crawled.reduce((n, c) => n + c.cursor[key] - c.start[key], run[key]);
    const next = yield* boundary("run checkpoint", () =>
      UrgiisRunCursor.checkpoint(
        {
          startedAt: run.startedAt,
          ...(run.runKind ? { runKind: run.runKind } : {}),
          ...(idle ? { retryAt: Math.min(...waits) } : {}),
          asOf: run.asOf,
          statePath: run.statePath,
          stateHash: stateChanged ? urgiisFingerprint(census) : run.stateHash,
          requests: spent("requests"),
          bytes: spent("bytes"),
          completed,
          emitted,
          active,
        },
        tenants,
      ),
    );
    return {
      ...total,
      cursor: next,
      status: failed
        ? "failed"
        : next.phase === "complete"
          ? "complete"
          : "paused",
      ...(begun ? { seed: resumed.seed } : {}),
      ...(stateChanged ? { checkpointState: census } : {}),
    } satisfies UrgiisRunResult;
  }).pipe(
    ProviderChunkClock.deadline({
      duration: PROVIDER_CHUNK_WALL_LIMIT,
      onTimeout: urgiisChunkTimeout,
    }),
  );
}
export function streamUrgiisRunFromProvider<E, R>(
  options: Omit<UrgiisOptions<E, R>, "readPage">,
) {
  return streamUrgiisRun({ ...options, readPage: readUrgiisPage });
}

/** Releases a challenge reader's browser immediately once no unfinished
 * browser-backed tenants remain in the run, so idle browsers do not stay billed
 * through hand-over chunks or staging/publish. */
export async function releaseUrgiisChallengeReaderIfDone(
  tenants: readonly Pick<UrgiisTenant, "code" | "transport">[],
  cursor: Pick<UrgiisRunCursor, "completed">,
  reader: Pick<BoatReader, "release"> | null | undefined,
): Promise<boolean> {
  const release = reader?.release;
  if (!release) return false;
  const completedCodes = new Set(cursor.completed.map((c) => c.code));
  const boatRemaining = tenants.some(
    (tenant) => tenant.transport === "boat" && !completedCodes.has(tenant.code),
  );
  if (boatRemaining) return false;
  await release().catch(() => undefined);
  return true;
}
