import { Effect, Option } from "effect";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import {
  EwepulletProviderError,
  ewepulletRequestGate,
  readEwepulletInventoryPage,
} from "./ewepullet-client";
import {
  EWEPULLET_MAX_PAGES,
  EwepulletCursor,
  type EwepulletCatalogCursor,
} from "./ewepullet-cursor";
import {
  parseEwepulletInventoryHtml,
  type EwepulletRecord,
} from "./ewepullet-parser";
import {
  ewepulletSnapshot,
  validateEwepulletSnapshot,
  type EwepulletCanonicalVehicle,
} from "./ewepullet-transform";
import { EWEPULLET_YARD, type EwepulletYard } from "./ewepullet-yard-metadata";
import { ingestionValidation } from "./ingestion-validation";
import {
  ProviderChunkClock,
  type ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";

const EWEPULLET_BATCH_SIZE = 250;
const EWEPULLET_CHUNK_SOFT_DEADLINE_MS = 140_000;

const attempt = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new EwepulletProviderError(operation, cause),
  });

export interface EwepulletStreamResult {
  source: "ewepullet";
  status: "paused" | "complete";
  cursor: EwepulletCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}

export interface EwepulletOptions<E, R> {
  startCursor?: unknown;
  maxPages?: number;
  readPage?: (
    page: number,
  ) => Effect.Effect<string, EwepulletProviderError | ProviderNotReadyDeferred>;
  onBatch: (vehicles: EwepulletCanonicalVehicle[]) => Effect.Effect<void, E, R>;
  onYards?: (yards: EwepulletYard[]) => Effect.Effect<void, E, R>;
}

const emptyAccounting: ConnectorChunkAccounting = {
  recordsProcessed: 0,
  recordsRejected: 0,
  recordsExcluded: 0,
  duplicateVehicles: 0,
};

export function streamEwepulletInventoryWithRequestGate<E, R>(
  options: EwepulletOptions<E, R>,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 10;
    if (
      !Number.isSafeInteger(budget) ||
      budget < 1 ||
      budget > EWEPULLET_MAX_PAGES
    ) {
      return yield* Effect.fail(
        new EwepulletProviderError(
          "chunk size",
          `Use 1 to ${EWEPULLET_MAX_PAGES} inventory pages per durable chunk`,
        ),
      );
    }

    let cursor = yield* attempt("checkpoint", () =>
      EwepulletCursor.parse(options.startCursor ?? EwepulletCursor.initial()),
    );

    if (cursor.phase === "complete") {
      const done: EwepulletStreamResult = {
        source: "ewepullet",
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
      ((page: number) => readEwepulletInventoryPage(page, gate));

    let pagesProcessed = 0;
    const started = Date.now();

    const publishComplete = (allRecords: readonly EwepulletRecord[]) =>
      Effect.gen(function* () {
        const snapshot = yield* attempt("complete-source quality", () => {
          const result = ewepulletSnapshot(allRecords);
          validateEwepulletSnapshot(result);
          return result;
        });

        if (options.onYards) yield* options.onYards([{ ...EWEPULLET_YARD }]);
        for (
          let offset = 0;
          offset < snapshot.vehicles.length;
          offset += EWEPULLET_BATCH_SIZE
        ) {
          yield* options.onBatch(
            snapshot.vehicles.slice(offset, offset + EWEPULLET_BATCH_SIZE),
          );
        }

        const complete = EwepulletCursor.complete();
        const done: EwepulletStreamResult = {
          source: "ewepullet",
          status: "complete",
          cursor: complete,
          count: snapshot.vehicles.length,
          pagesProcessed,
          errors: [],
          warnings: [],
          observedVins: snapshot.observedVins,
          accounting: snapshot.accounting,
        };
        return done;
      });

    while (
      cursor.phase === "catalog" &&
      pagesProcessed < budget &&
      Date.now() - started < EWEPULLET_CHUNK_SOFT_DEADLINE_MS
    ) {
      const current: EwepulletCatalogCursor = cursor;
      const pageNumber = current.nextPage;
      const htmlOption = yield* readPage(pageNumber).pipe(
        ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
      );
      if (Option.isNone(htmlOption)) break;

      const parsed = yield* attempt(`inventory page ${pageNumber}`, () =>
        parseEwepulletInventoryHtml(htmlOption.value, pageNumber),
      );
      pagesProcessed++;

      if (parsed.records.length === 0) {
        if (current.pagesFetched === 0) {
          return yield* Effect.fail(
            new EwepulletProviderError(
              "empty catalog",
              "Nordstrom's Ewe Pullet inventory page 1 returned 0 vehicles",
            ),
          );
        }
        return yield* publishComplete(current.records);
      }

      const combinedRecords = [...current.records, ...parsed.records];

      if (!parsed.hasNext) {
        return yield* publishComplete(combinedRecords);
      }

      if (
        pageNumber >= EWEPULLET_MAX_PAGES ||
        parsed.lastPage > EWEPULLET_MAX_PAGES
      ) {
        return yield* Effect.fail(
          new EwepulletProviderError(
            "catalog bound",
            `Nordstrom's Ewe Pullet exceeded ${EWEPULLET_MAX_PAGES} inventory pages without reaching a terminal page`,
          ),
        );
      }

      cursor = yield* attempt(`checkpoint after page ${pageNumber}`, () =>
        EwepulletCursor.checkpoint({
          source: "ewepullet",
          version: 1,
          scope: current.scope,
          phase: "catalog",
          nextPage: pageNumber + 1,
          expectedLastPage: parsed.lastPage,
          pagesFetched: current.pagesFetched + 1,
          records: combinedRecords,
        }),
      );
    }

    const paused: EwepulletStreamResult = {
      source: "ewepullet",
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
    Effect.timeoutFail({
      duration: "3 minutes",
      onTimeout: () =>
        new EwepulletProviderError(
          "chunk deadline",
          "Three-minute chunk budget exceeded; resume from the last validated checkpoint",
        ),
    }),
  );
}

export function streamEwepulletInventory<E, R>(
  options: EwepulletOptions<E, R>,
) {
  return streamEwepulletInventoryWithRequestGate(options, ewepulletRequestGate);
}
