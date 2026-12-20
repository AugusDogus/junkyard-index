import { Effect, Option } from "effect";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import { ingestionValidation } from "./ingestion-validation";
import {
  PicknpullsaProviderError,
  picknpullsaRequestGate,
  readPicknpullsaPage,
} from "./picknpullsa-client";
import {
  PicknpullsaCursor,
  PicknpullsaCursorSchema,
  type PicknpullsaProgress,
} from "./picknpullsa-cursor";
import { parsePicknpullsaInventoryPage } from "./picknpullsa-parser";
import {
  type PicknpullsaCanonicalVehicle,
  picknpullsaSnapshot,
  validatePicknpullsaSnapshot,
} from "./picknpullsa-transform";
import {
  PICKNPULLSA_YARD,
  type PicknpullsaYard,
} from "./picknpullsa-yard-metadata";
import {
  ProviderChunkClock,
  type ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";

const PICKNPULLSA_BATCH_SIZE = 250;
const PICKNPULLSA_CHUNK_SOFT_DEADLINE_MS = 140_000;

const attempt = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new PicknpullsaProviderError(operation, cause),
  });

export interface PicknpullsaStreamResult {
  source: "picknpullsa";
  status: "paused" | "complete";
  cursor: PicknpullsaCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}

export interface PicknpullsaOptions<E, R> {
  startCursor?: unknown;
  maxPages?: number;
  readPage?: (
    page: number,
  ) => Effect.Effect<
    string,
    PicknpullsaProviderError | ProviderNotReadyDeferred
  >;
  onBatch: (
    vehicles: PicknpullsaCanonicalVehicle[],
  ) => Effect.Effect<void, E, R>;
  onYards?: (yards: PicknpullsaYard[]) => Effect.Effect<void, E, R>;
}

const emptyAccounting: ConnectorChunkAccounting = {
  recordsProcessed: 0,
  recordsRejected: 0,
  recordsExcluded: 0,
  duplicateVehicles: 0,
};

export function streamPicknpullsaInventoryWithRequestGate<E, R>(
  options: PicknpullsaOptions<E, R>,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 40;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 60) {
      return yield* Effect.fail(
        new PicknpullsaProviderError(
          "chunk size",
          "Use 1 to 60 inventory pages per durable chunk",
        ),
      );
    }

    let cursor = yield* attempt("checkpoint", () =>
      PicknpullsaCursorSchema.parse(
        options.startCursor ?? PicknpullsaCursor.initial,
      ),
    );

    if (cursor.phase === "complete") {
      const done: PicknpullsaStreamResult = {
        source: "picknpullsa",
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
      options.readPage ?? ((page: number) => readPicknpullsaPage(page, gate));

    let pagesProcessed = 0;
    const started = Date.now();

    while (
      cursor.phase === "catalog" &&
      pagesProcessed < budget &&
      Date.now() - started < PICKNPULLSA_CHUNK_SOFT_DEADLINE_MS
    ) {
      const current: PicknpullsaProgress = cursor;
      const pageNumber = current.nextPage;
      const htmlOption = yield* readPage(pageNumber).pipe(
        ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
      );
      if (Option.isNone(htmlOption)) break;

      const parsed = yield* attempt(`inventory page ${pageNumber}`, () =>
        parsePicknpullsaInventoryPage(htmlOption.value, pageNumber),
      );

      if (
        current.expectedTotalPages !== null &&
        parsed.totalPages !== current.expectedTotalPages
      ) {
        return yield* Effect.fail(
          new PicknpullsaProviderError(
            "catalog drift",
            `Pick-N-Pull San Antonio total pages changed mid-crawl from ${current.expectedTotalPages} to ${parsed.totalPages} on page ${pageNumber}; restart from page 1`,
          ),
        );
      }

      const expectedTotalPages =
        current.expectedTotalPages ?? parsed.totalPages;
      const records = [...current.records, ...parsed.records];
      pagesProcessed++;

      if (pageNumber >= expectedTotalPages) {
        const snapshot = yield* attempt("complete-source quality", () => {
          const result = picknpullsaSnapshot(records);
          validatePicknpullsaSnapshot(result);
          return result;
        });

        if (options.onYards) yield* options.onYards([{ ...PICKNPULLSA_YARD }]);
        for (
          let offset = 0;
          offset < snapshot.vehicles.length;
          offset += PICKNPULLSA_BATCH_SIZE
        ) {
          yield* options.onBatch(
            snapshot.vehicles.slice(offset, offset + PICKNPULLSA_BATCH_SIZE),
          );
        }

        const finished: PicknpullsaStreamResult = {
          source: "picknpullsa",
          status: "complete",
          cursor: PicknpullsaCursor.complete,
          count: snapshot.vehicles.length,
          pagesProcessed,
          errors: [],
          warnings: [],
          observedVins: snapshot.observedVins,
          accounting: snapshot.accounting,
        };
        return finished;
      }

      cursor = yield* attempt("checkpoint advance", () =>
        PicknpullsaCursor.checkpoint({
          source: current.source,
          version: current.version,
          scope: current.scope,
          checksum: current.checksum,
          phase: "catalog",
          nextPage: pageNumber + 1,
          expectedTotalPages,
          records,
        }),
      );
    }

    const paused: PicknpullsaStreamResult = {
      source: "picknpullsa",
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
        new PicknpullsaProviderError(
          "chunk deadline",
          "Three-minute chunk budget exceeded; retain the previous checkpoint",
        ),
    }),
  );
}

export function streamPicknpullsaInventory<E, R>(
  options: PicknpullsaOptions<E, R>,
) {
  return streamPicknpullsaInventoryWithRequestGate(
    options,
    picknpullsaRequestGate,
  );
}
