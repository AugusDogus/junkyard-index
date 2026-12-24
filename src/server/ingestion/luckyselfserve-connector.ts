import { Effect, Option } from "effect";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import { ingestionValidation } from "./ingestion-validation";
import {
  LuckyselfserveProviderError,
  luckyselfserveRequestGate,
  readLuckyselfservePage,
} from "./luckyselfserve-client";
import {
  LuckyselfserveCursor,
  type LuckyselfserveCatalogCursor,
} from "./luckyselfserve-cursor";
import { parseLuckyselfserveAjaxPage } from "./luckyselfserve-parser";
import {
  luckyselfserveSnapshot,
  validateLuckyselfserveSnapshot,
  type LuckyselfserveCanonicalVehicle,
} from "./luckyselfserve-transform";
import {
  LUCKYSELFSERVE_PAGE_SIZE,
  LUCKYSELFSERVE_YARD,
  type LuckyselfserveYard,
} from "./luckyselfserve-yard-metadata";
import {
  ProviderChunkClock,
  type ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";

const LUCKYSELFSERVE_BATCH_SIZE = 250;
const LUCKYSELFSERVE_CHUNK_SOFT_DEADLINE_MS = 140_000;

const attempt = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new LuckyselfserveProviderError(operation, cause),
  });

export interface LuckyselfserveStreamResult {
  source: "luckyselfserve";
  status: "paused" | "complete";
  cursor: LuckyselfserveCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}

export interface LuckyselfserveOptions<E, R> {
  startCursor?: unknown;
  maxPages?: number;
  readPage?: (
    page: number,
  ) => Effect.Effect<
    string,
    LuckyselfserveProviderError | ProviderNotReadyDeferred
  >;
  onBatch: (
    vehicles: LuckyselfserveCanonicalVehicle[],
  ) => Effect.Effect<void, E, R>;
  onYards?: (yards: LuckyselfserveYard[]) => Effect.Effect<void, E, R>;
}

const emptyAccounting: ConnectorChunkAccounting = {
  recordsProcessed: 0,
  recordsRejected: 0,
  recordsExcluded: 0,
  duplicateVehicles: 0,
};

export function streamLuckyselfserveInventoryWithRequestGate<E, R>(
  options: LuckyselfserveOptions<E, R>,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 10;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 25) {
      return yield* Effect.fail(
        new LuckyselfserveProviderError(
          "chunk size",
          "Use 1 to 25 catalog pages per durable chunk",
        ),
      );
    }

    let cursor = yield* attempt("checkpoint", () =>
      LuckyselfserveCursor.parse(
        options.startCursor ?? LuckyselfserveCursor.initial(),
      ),
    );

    if (cursor.phase === "complete") {
      const done: LuckyselfserveStreamResult = {
        source: "luckyselfserve",
        status: "complete",
        cursor,
        count: 0,
        pagesProcessed: 0,
        errors: [],
        warnings: [],
        observedVins: [],
        accounting: { ...emptyAccounting },
      };
      return done;
    }

    const readPage =
      options.readPage ??
      ((page: number) => readLuckyselfservePage(page, gate));

    let pagesProcessed = 0;
    const started = Date.now();

    while (
      cursor.phase === "catalog" &&
      pagesProcessed < budget &&
      Date.now() - started < LUCKYSELFSERVE_CHUNK_SOFT_DEADLINE_MS
    ) {
      const current: LuckyselfserveCatalogCursor = cursor;
      const pageNumber = current.nextPage;
      const rawJsonOption = yield* readPage(pageNumber).pipe(
        ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
      );
      if (Option.isNone(rawJsonOption)) break;

      const parsed = yield* attempt(`catalog page ${pageNumber}`, () =>
        parseLuckyselfserveAjaxPage(rawJsonOption.value, pageNumber),
      );

      if (
        current.expectedTotal !== null &&
        parsed.total !== current.expectedTotal
      ) {
        return yield* Effect.fail(
          new LuckyselfserveProviderError(
            "catalog drift",
            `Lucky's Self Serve catalog total changed mid-crawl from ${current.expectedTotal} to ${parsed.total} on page ${pageNumber}; restart from page 1`,
          ),
        );
      }

      const expectedTotal = current.expectedTotal ?? parsed.total;
      const records = [...current.records, ...parsed.records];
      const lastPage = Math.ceil(expectedTotal / LUCKYSELFSERVE_PAGE_SIZE);
      pagesProcessed++;

      if (pageNumber >= lastPage) {
        const snapshot = yield* attempt("complete-source quality", () => {
          if (records.length !== expectedTotal) {
            throw new Error(
              `Lucky's Self Serve collected ${records.length} records; expected ${expectedTotal}`,
            );
          }
          const result = luckyselfserveSnapshot(records);
          validateLuckyselfserveSnapshot(result);
          return result;
        });

        if (options.onYards) {
          yield* options.onYards([{ ...LUCKYSELFSERVE_YARD }]);
        }
        for (
          let offset = 0;
          offset < snapshot.vehicles.length;
          offset += LUCKYSELFSERVE_BATCH_SIZE
        ) {
          yield* options.onBatch(
            snapshot.vehicles.slice(offset, offset + LUCKYSELFSERVE_BATCH_SIZE),
          );
        }

        const finished: LuckyselfserveStreamResult = {
          source: "luckyselfserve",
          status: "complete",
          cursor: LuckyselfserveCursor.complete(),
          count: snapshot.vehicles.length,
          pagesProcessed,
          errors: [],
          warnings: [],
          observedVins: snapshot.observedVins,
          accounting: snapshot.accounting,
        };
        return finished;
      }

      cursor = yield* attempt(`checkpoint after page ${pageNumber}`, () =>
        LuckyselfserveCursor.checkpoint({
          source: current.source,
          version: current.version,
          scope: current.scope,
          phase: "catalog",
          nextPage: pageNumber + 1,
          expectedTotal,
          records,
        }),
      );
    }

    const paused: LuckyselfserveStreamResult = {
      source: "luckyselfserve",
      status: "paused",
      cursor,
      count: 0,
      pagesProcessed,
      errors: [],
      warnings: [],
      observedVins: [],
      accounting: { ...emptyAccounting },
    };
    return paused;
  }).pipe(
    ProviderChunkClock.deadline({
      duration: "3 minutes",
      onTimeout: () =>
        new LuckyselfserveProviderError(
          "chunk deadline",
          "Three-minute chunk budget exceeded; retain the previous checkpoint",
        ),
    }),
  );
}

export function streamLuckyselfserveInventory<E, R>(
  options: LuckyselfserveOptions<E, R>,
) {
  return streamLuckyselfserveInventoryWithRequestGate(
    options,
    luckyselfserveRequestGate,
  );
}
