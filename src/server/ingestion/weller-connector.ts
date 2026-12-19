import { Effect, Option } from "effect";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import { ingestionValidation } from "./ingestion-validation";
import {
  ProviderChunkClock,
  type ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";
import {
  WellerProviderError,
  readWellerPage,
  wellerRequestGate,
} from "./weller-client";
import {
  WellerCursor,
  WellerCursorSchema,
  type WellerProgress,
} from "./weller-cursor";
import { parseWellerAjaxPage } from "./weller-parser";
import {
  validateWellerSnapshot,
  wellerSnapshot,
  type WellerCanonicalVehicle,
} from "./weller-transform";
import {
  WELLER_PAGE_SIZE,
  WELLER_YARD,
  type WellerYard,
} from "./weller-yard-metadata";

const WELLER_BATCH_SIZE = 250;
const WELLER_CHUNK_SOFT_DEADLINE_MS = 140_000;

const attempt = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new WellerProviderError(operation, cause),
  });

export interface WellerStreamResult {
  source: "weller";
  status: "paused" | "complete";
  cursor: WellerCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}

export interface WellerOptions<E, R> {
  startCursor?: unknown;
  maxPages?: number;
  readPage?: (
    page: number,
  ) => Effect.Effect<string, WellerProviderError | ProviderNotReadyDeferred>;
  onBatch: (vehicles: WellerCanonicalVehicle[]) => Effect.Effect<void, E, R>;
  onYards?: (yards: WellerYard[]) => Effect.Effect<void, E, R>;
}

const emptyAccounting: ConnectorChunkAccounting = {
  recordsProcessed: 0,
  recordsRejected: 0,
  recordsExcluded: 0,
  duplicateVehicles: 0,
};

export function streamWellerInventoryWithRequestGate<E, R>(
  options: WellerOptions<E, R>,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 10;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 20) {
      return yield* Effect.fail(
        new WellerProviderError(
          "chunk size",
          "Use 1 to 20 catalog pages per durable chunk",
        ),
      );
    }

    let cursor = yield* attempt("checkpoint", () =>
      WellerCursorSchema.parse(options.startCursor ?? WellerCursor.initial),
    );

    if (cursor.phase === "complete") {
      const done: WellerStreamResult = {
        source: "weller",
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
      options.readPage ?? ((page: number) => readWellerPage(page, gate));

    let pagesProcessed = 0;
    const started = Date.now();

    while (
      cursor.phase === "catalog" &&
      pagesProcessed < budget &&
      Date.now() - started < WELLER_CHUNK_SOFT_DEADLINE_MS
    ) {
      const current: WellerProgress = cursor;
      const pageNumber = current.nextPage;
      const rawJsonOption = yield* readPage(pageNumber).pipe(
        ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
      );
      if (Option.isNone(rawJsonOption)) break;

      const parsed = yield* attempt(`catalog page ${pageNumber}`, () =>
        parseWellerAjaxPage(rawJsonOption.value, pageNumber),
      );

      if (
        current.expectedTotal !== null &&
        parsed.total !== current.expectedTotal
      ) {
        return yield* Effect.fail(
          new WellerProviderError(
            "catalog drift",
            `Weller catalog total changed mid-crawl from ${current.expectedTotal} to ${parsed.total} on page ${pageNumber}; restart from page 1`,
          ),
        );
      }

      const expectedTotal = current.expectedTotal ?? parsed.total;
      const records = [...current.records, ...parsed.records];
      const lastPage = Math.ceil(expectedTotal / WELLER_PAGE_SIZE);
      pagesProcessed++;

      if (pageNumber >= lastPage) {
        const snapshot = yield* attempt("complete-source quality", () => {
          if (records.length !== expectedTotal) {
            throw new Error(
              `Weller collected ${records.length} records; expected ${expectedTotal}`,
            );
          }
          const result = wellerSnapshot(records);
          validateWellerSnapshot(result);
          return result;
        });

        if (options.onYards) yield* options.onYards([{ ...WELLER_YARD }]);
        for (
          let offset = 0;
          offset < snapshot.vehicles.length;
          offset += WELLER_BATCH_SIZE
        ) {
          yield* options.onBatch(
            snapshot.vehicles.slice(offset, offset + WELLER_BATCH_SIZE),
          );
        }

        const finished: WellerStreamResult = {
          source: "weller",
          status: "complete",
          cursor: WellerCursor.complete,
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
        WellerCursor.checkpoint({
          source: current.source,
          version: current.version,
          scope: current.scope,
          checksum: current.checksum,
          phase: "catalog",
          nextPage: pageNumber + 1,
          expectedTotal,
          records,
        }),
      );
    }

    const paused: WellerStreamResult = {
      source: "weller",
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
        new WellerProviderError(
          "chunk deadline",
          "Three-minute chunk budget exceeded; retain the previous checkpoint",
        ),
    }),
  );
}

export function streamWellerInventory<E, R>(options: WellerOptions<E, R>) {
  return streamWellerInventoryWithRequestGate(options, wellerRequestGate);
}
