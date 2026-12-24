import { Clock, Effect, Option } from "effect";
import { UrgiisCensus } from "./urgiis-census";
import { resumeUrgiisCensus } from "./urgiis-census-session";
import { readUrgiisPage, urgiisError } from "./urgiis-client";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import {
  UrgiisStreamResult,
  boundary,
  crawlUrgiisTenants,
  urgiisTenantSnapshot,
  urgiisChunkTimeout,
  type UrgiisOptions,
} from "./urgiis-connector";
import { URGIIS_MAX_REQUESTS } from "./urgiis-cursor";
import {
  ProviderChunkClock,
  type ProviderChunkDeferral,
} from "./provider-chunk-clock";
import { UrgiisRunCursor } from "./urgiis-run-cursor";
import { UrgiisTenant } from "./urgiis-tenant";
import { urgiisFingerprint } from "./urgiis-traversal";

export type UrgiisRunResult = UrgiisStreamResult<UrgiisRunCursor>;

/** The Worker drops a chunk four minutes after sending it, with every tenant's
 * pages, and that includes loading the checkpoint before the first page and
 * saving it after the last. Measured from the request's arrival, a tenant starts
 * another page only before the first limit, and each page, retries included,
 * ends by the second. The minute left covers the save and, on a first chunk, the
 * container's start (docs/runbooks/urgiis-ingestion.md, "Yards in parallel"). */
export const URGIIS_LAST_PAGE_START_MS = 90_000;
export const URGIIS_LAST_PAGE_END_MS = 180_000;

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
  },
) {
  return Effect.gen(function* () {
    const requestedAt = options.requestedAt ?? (yield* Clock.currentTimeMillis);
    const tenants = options.tenants ?? URGIIS_TENANTS;
    const budget = options.maxPages ?? 3;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 3)
      return yield* Effect.fail(
        urgiisError("chunk budget", "Use 1 to 3 native pages per tenant"),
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
    const reading = UrgiisTenant.active(
      tenants,
      run.completed.map((c) => c.code),
    );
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
    /** `options.readPage` for one tenant, within the chunk's page limits. A
     * page that would start or end too late moves to the next chunk, where it
     * goes first. A first page that ends too late is a failed read, which the
     * crawl counts and gives up on as usual. */
    const pageReader = (): typeof options.readPage => {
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
          const read = yield* options
            .readPage(url, tenant)
            .pipe(
              Effect.timeoutOption(
                Math.max(0, URGIIS_LAST_PAGE_END_MS - elapsed),
              ),
            );
          if (Option.isSome(read)) return read.value;
          if (!first) return yield* nextChunk;
          return yield* Effect.fail(
            urgiisError(
              "request/body " + url,
              "The page and its retries did not finish within this chunk",
            ),
          );
        });
    };
    const evidence = (tenant: UrgiisTenant): UrgiisCensus => ({
      version: 1,
      tenants: resumed.census.tenants.filter((t) => t.code === tenant.code),
    });
    const crawled = yield* Effect.forEach(
      reading,
      (tenant) =>
        Effect.gen(function* () {
          const start =
            run.active.find((a) => a.code === tenant.code)?.cursor ??
            (yield* boundary("begin " + tenant.code, () =>
              UrgiisRunCursor.begin(run, tenant),
            ));
          const waiting = { code: tenant.code, start, cursor: start };
          if (start.retryAt !== undefined && wallNow < start.retryAt)
            return { ...waiting, result: null, deferral: null };
          return yield* crawlUrgiisTenants(
            {
              ...options,
              tenants: [tenant],
              // Handed over below, in tenant order.
              onBatch: () => Effect.void,
              onYards: undefined,
              readPage: pageReader(),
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
        }),
      { concurrency: "unbounded" },
    );
    const results = crawled.flatMap(({ result }) => result ?? []);
    const [deferral] = crawled.flatMap((c) => c.deferral ?? []);
    const finishedNext = (
      done: UrgiisRunCursor["completed"],
      emitted: number,
    ) => done.find((c) => c.code === tenants[emitted]?.code);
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
    const active = crawled.flatMap(({ code, cursor: own }) =>
      own.phase === "complete" ? [] : [{ code, cursor: own }],
    );
    const completed = [
      ...run.completed,
      ...crawled.flatMap(({ cursor: own }) => own.completed),
    ];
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
    const idle =
      !finishedNext(completed, emitted) &&
      waits.length > 0 &&
      waits.length ===
        UrgiisTenant.active(
          tenants,
          completed.map((c) => c.code),
        ).length;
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
      duration: "8 minutes",
      onTimeout: urgiisChunkTimeout,
    }),
  );
}
export function streamUrgiisRunFromProvider<E, R>(
  options: Omit<UrgiisOptions<E, R>, "readPage">,
) {
  return streamUrgiisRun({ ...options, readPage: readUrgiisPage });
}
