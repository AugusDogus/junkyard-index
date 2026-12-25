import { Effect, Scope } from "effect";
import type { ConnectorChunkResult } from "./connector-chunk";
import type { PypActiveCursor, PypStoreCursor } from "./durable-cursor";
import { PypSessionError } from "./errors";
import { ingestionValidation } from "./ingestion-validation";
import { PausedChunkWait } from "./paused-chunk-wait";
import {
  ProviderNotReadyDeferred,
  type DeferralCooldown,
} from "./provider-chunk-clock";
import type { PypInventoryPage, PypLocation } from "./pyp-api";
import {
  acquireDirectPypSession,
  PypHttpStatusError,
} from "./pyp-direct-session";
import { transformPypVehicle } from "./pyp-transform";
import type { CanonicalVehicle } from "./types";
import { pypYard, type OnYards } from "./yard-metadata";

const DEFAULT_PAGE_CONCURRENCY = 10;
const PYP_PAGE_SIZE = 10;
export const PYP_MAX_RUN_MS = 24 * 60 * 60 * 1000;
const PYP_DEFERRAL_COOLDOWN: DeferralCooldown = {
  delayMs: 5 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
};

export type PypStreamResult = ConnectorChunkResult<"pyp", PypStoreCursor>;

function processPage(
  page: PypInventoryPage,
  locationMap: ReadonlyMap<string, PypLocation>,
): {
  readonly vehicleCount: number;
  readonly canonical: CanonicalVehicle[];
} {
  const canonical: CanonicalVehicle[] = [];
  for (const card of page.vehicles) {
    const transformed = transformPypVehicle(card, locationMap);
    if (transformed) canonical.push(transformed);
  }
  return {
    vehicleCount: page.vehicles.length,
    canonical,
  };
}

function assertMinLocations(locations: readonly PypLocation[]) {
  if (locations.length < 20) {
    throw new Error(
      `PYP returned only ${locations.length} locations (expected 20+). ` +
        `This likely means PYP locations are currently unavailable. Aborting PYP ingestion for this run.`,
    );
  }
}

function orderedStoreCodes(locations: readonly PypLocation[]): string[] {
  const codes = locations.map((location) => location.locationCode).sort();
  if (new Set(codes).size !== codes.length) {
    throw new Error("PYP location list contains duplicate store codes");
  }
  return codes;
}

function assertSameStores(expected: string[] | null, actual: string[]) {
  if (
    expected !== null &&
    (expected.length !== actual.length ||
      expected.some((code, index) => code !== actual[index]))
  ) {
    throw new Error(
      "PYP store list changed during the inventory run. Start a new run so every store is crawled exactly once.",
    );
  }
}

function deferrableHttpError(
  error: PypSessionError,
): PypHttpStatusError | null {
  if (!(error.cause instanceof PypHttpStatusError)) return null;
  if (
    error.cause.status === 429 ||
    (error.cause.status === 403 && error.cause.challenge)
  ) {
    return error.cause;
  }
  return null;
}

// Freeze the store list in the cursor so a changing directory cannot silently
// skip a yard while a run moves between durable workflow chunks.
export function streamPypInventory<E, R>(options: {
  onBatch: (vehicles: CanonicalVehicle[]) => Effect.Effect<void, E, R>;
  onYards?: OnYards;
  cursor: PypStoreCursor;
  maxPages?: number;
  concurrency?: number;
  now?: () => number;
}): Effect.Effect<
  PypStreamResult,
  PypSessionError | ProviderNotReadyDeferred | E,
  Scope.Scope | R
> {
  return Effect.gen(function* () {
    const now = options.now ?? Date.now;
    const crawlStartedAt =
      options.cursor.storeCodes === null
        ? Math.trunc(now())
        : options.cursor.startedAt;
    const assertRunFresh = () =>
      ingestionValidation({
        try: () => {
          if (crawlStartedAt === undefined) return;
          const currentNow = now();
          if (crawlStartedAt - currentNow > 5 * 60_000) {
            throw new Error(
              "PYP run start timestamp is more than 5 minutes in the future, so this checkpoint cannot be trusted. Published inventory is unchanged; start a fresh crawl.",
            );
          }
          if (currentNow - crawlStartedAt > PYP_MAX_RUN_MS) {
            throw new Error(
              "PYP 24-hour crawl limit exceeded, so this run's evidence is too old to publish. Published inventory is unchanged; start a fresh crawl.",
            );
          }
        },
        catch: (cause) => new PypSessionError({ phase: "open", cause }),
      });

    yield* assertRunFresh();

    const session = yield* acquireDirectPypSession().pipe(
      Effect.mapError((error): PypSessionError | ProviderNotReadyDeferred => {
        const httpError = deferrableHttpError(error);
        if (httpError) {
          return new ProviderNotReadyDeferred({
            provider: "PYP",
            detail: httpError.message,
            cooldown: {
              ...PYP_DEFERRAL_COOLDOWN,
              delayMs: Math.max(
                PYP_DEFERRAL_COOLDOWN.delayMs,
                httpError.retryAfterMs ?? 0,
              ),
            },
          });
        }
        return error;
      }),
    );

    const storeCodes = yield* ingestionValidation({
      try: () => {
        assertMinLocations(session.locations);
        const codes = orderedStoreCodes(session.locations);
        assertSameStores(options.cursor.storeCodes, codes);
        return codes;
      },
      catch: (cause) => new PypSessionError({ phase: "open", cause }),
    });
    const locationMap = new Map(
      session.locations.map((location) => [location.locationCode, location]),
    );
    if (options.onYards) yield* options.onYards(session.locations.map(pypYard));

    let cursor: PypActiveCursor = {
      source: "pyp",
      storeCodes,
      ...(crawlStartedAt !== undefined ? { startedAt: crawlStartedAt } : {}),
      storeIndex: options.cursor.storeIndex,
      page: options.cursor.page,
    };
    let count = 0;
    let pagesProcessed = 0;
    const errors: string[] = [];
    const maxPages = Math.max(1, options.maxPages ?? Number.MAX_SAFE_INTEGER);
    const concurrency = Math.max(
      1,
      Math.floor(options.concurrency ?? DEFAULT_PAGE_CONCURRENCY),
    );
    let deferredEarly = false;
    let lastStoreCode: string | null = null;
    let lastPageVehicleCount: number | null = null;

    yield* Effect.logInfo(
      `[PYP] Streaming inventory from ${storeCodes.length} stores via /yard-inventory HTML pages (concurrency=${concurrency})`,
    );

    while (cursor.storeIndex < storeCodes.length && pagesProcessed < maxPages) {
      const storeCode = storeCodes[cursor.storeIndex];
      if (storeCode === undefined) {
        return yield* Effect.fail(
          new PypSessionError({
            phase: "fetch",
            cause: new Error(`PYP store index ${cursor.storeIndex} is missing`),
          }),
        );
      }
      if (storeCode !== lastStoreCode) {
        lastStoreCode = storeCode;
        lastPageVehicleCount = null;
      }

      const remainingPages = maxPages - pagesProcessed;
      // Always probe page 0 alone so empty or single-page yards never issue
      // speculative follow-up requests.
      const windowSize =
        cursor.page === 0 ? 1 : Math.min(concurrency, remainingPages);
      const startPage = cursor.page;
      const requestedPages = Array.from(
        { length: windowSize },
        (_, offset) => startPage + offset,
      );

      const results =
        windowSize > 1 && session.fetchInventoryPages
          ? yield* session.fetchInventoryPages(storeCode, requestedPages)
          : yield* Effect.forEach(
              requestedPages,
              (pageNumber) =>
                session
                  .fetchInventoryPage(storeCode, pageNumber)
                  .pipe(Effect.either),
              { concurrency: windowSize },
            );

      let stopChunk = false;
      for (let index = 0; index < results.length; index++) {
        const expectedPage = startPage + index;
        const outcome = results[index];
        if (!outcome) break;

        if (outcome._tag === "Left") {
          const httpError = deferrableHttpError(outcome.left);
          if (httpError) {
            const detail = `PYP store ${storeCode} page ${expectedPage}: ${httpError.message}.`;
            const retryAfterMs = httpError.retryAfterMs ?? 0;
            if (pagesProcessed > 0) {
              yield* PausedChunkWait.record({
                message: detail,
                cooldown: {
                  ...PYP_DEFERRAL_COOLDOWN,
                  retryAfterMs,
                },
              });
              deferredEarly = true;
              stopChunk = true;
              break;
            }
            return yield* Effect.fail(
              new ProviderNotReadyDeferred({
                provider: "PYP",
                detail,
                cooldown: {
                  ...PYP_DEFERRAL_COOLDOWN,
                  delayMs: Math.max(
                    PYP_DEFERRAL_COOLDOWN.delayMs,
                    retryAfterMs,
                  ),
                },
              }),
            );
          }

          const message = `PYP store ${storeCode} page ${expectedPage}: ${outcome.left.message}. No checkpoint advanced; inspect PYP access from this runtime.`;
          yield* Effect.logError(message);
          errors.push(message);
          stopChunk = true;
          break;
        }

        const fetched = outcome.right;
        if (fetched.kind === "not_found") {
          // PYP's Laravel pagination emits data-next-page on full 10-card final pages
          // when a yard's total inventory is an exact multiple of 10 (e.g. store 1215
          // Memphis with 1,040 vehicles: page 104 has 10 cards + data-next-page, and
          // page 105 returns HTTP 404). Complete the store cleanly after a full-page
          // boundary (or when resuming a chunk at expectedPage > 0), while failing
          // closed on page 0 or after a partial (<10 card) page.
          if (
            expectedPage > 0 &&
            (lastPageVehicleCount === null ||
              lastPageVehicleCount >= PYP_PAGE_SIZE)
          ) {
            yield* Effect.logInfo(
              `[PYP] Store ${storeCode} page ${expectedPage} returned HTTP 404 after full page boundary; completing store`,
            );
            cursor = {
              ...cursor,
              storeIndex: cursor.storeIndex + 1,
              page: 0,
            };
            lastPageVehicleCount = null;
            break;
          }
          const message = `PYP store ${storeCode} page ${expectedPage}: response returned HTTP 404 after previous page indicated more vehicles. No checkpoint advanced; inspect the PYP pagination contract.`;
          yield* Effect.logError(message);
          errors.push(message);
          stopChunk = true;
          break;
        }

        const page = fetched.page;
        if (
          page.storeCode !== storeCode ||
          page.pageNumber !== expectedPage + 1
        ) {
          const message = `PYP store ${storeCode} page ${expectedPage}: response does not match the request. Expected store ${storeCode}, page ${expectedPage + 1}; got store ${page.storeCode}, page ${page.pageNumber}. No checkpoint advanced; inspect the PYP page contract.`;
          yield* Effect.logError(message);
          errors.push(message);
          stopChunk = true;
          break;
        }

        const result = processPage(page, locationMap);
        if (result.canonical.length > 0) {
          yield* options.onBatch(result.canonical);
        }
        count += result.canonical.length;
        pagesProcessed++;
        lastPageVehicleCount = result.vehicleCount;
        yield* Effect.logInfo(
          `[PYP] Store ${storeCode} page ${expectedPage}: ${result.vehicleCount} vehicles fetched, ${result.canonical.length} transformed (${count} this chunk)`,
        );

        if (!page.hasNextPage) {
          cursor = {
            ...cursor,
            storeIndex: cursor.storeIndex + 1,
            page: 0,
          };
          lastPageVehicleCount = null;
          // Discard any speculative trailing pages fetched past the store's final page.
          break;
        }

        cursor = { ...cursor, page: expectedPage + 1 };
      }

      if (stopChunk) break;
    }

    const status =
      errors.length > 0
        ? "failed"
        : !deferredEarly && cursor.storeIndex === storeCodes.length
          ? "complete"
          : "paused";
    if (status === "complete") yield* assertRunFresh();
    yield* Effect.logInfo(
      `[PYP] Per-store stream ${status}: ${count} vehicles across ${pagesProcessed} pages, ${errors.length} errors`,
    );
    return {
      source: "pyp" as const,
      status,
      cursor,
      count,
      errors,
      pagesProcessed,
    };
  });
}
