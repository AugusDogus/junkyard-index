import { Effect, Option } from "effect";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import { ingestionValidation } from "./ingestion-validation";
import {
  JandjProviderError,
  jandjRequestGate,
  readJandjProductsPage,
} from "./jandj-client";
import {
  JANDJ_MAX_PAGES,
  JandjCursor,
  type JandjCatalogCursor,
} from "./jandj-cursor";
import { mergeJandjDonorRecords, parseJandjProductsPage } from "./jandj-parser";
import {
  jandjSnapshot,
  validateJandjSnapshot,
  type JandjCanonicalVehicle,
} from "./jandj-transform";
import { JANDJ_YARD, type JandjYard } from "./jandj-yard-metadata";
import {
  ProviderChunkClock,
  type ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";

const JANDJ_BATCH_SIZE = 250;
const JANDJ_CHUNK_SOFT_DEADLINE_MS = 140_000;

const attempt = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new JandjProviderError(operation, cause),
  });

export interface JandjStreamResult {
  source: "jandj";
  status: "paused" | "complete";
  cursor: JandjCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}

export interface JandjOptions<E, R> {
  startCursor?: unknown;
  maxPages?: number;
  readPage?: (
    page: number,
  ) => Effect.Effect<string, JandjProviderError | ProviderNotReadyDeferred>;
  onBatch: (vehicles: JandjCanonicalVehicle[]) => Effect.Effect<void, E, R>;
  onYards?: (yards: JandjYard[]) => Effect.Effect<void, E, R>;
}

const emptyAccounting: ConnectorChunkAccounting = {
  recordsProcessed: 0,
  recordsRejected: 0,
  recordsExcluded: 0,
  duplicateVehicles: 0,
};

export function streamJandjInventoryWithRequestGate<E, R>(
  options: JandjOptions<E, R>,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 15;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 40) {
      return yield* Effect.fail(
        new JandjProviderError(
          "chunk size",
          "Use 1 to 40 Shopify products pages per durable chunk",
        ),
      );
    }

    let cursor = yield* attempt("checkpoint", () =>
      JandjCursor.parse(options.startCursor ?? JandjCursor.initial()),
    );

    if (cursor.phase === "complete") {
      const done: JandjStreamResult = {
        source: "jandj",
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
      options.readPage ?? ((page: number) => readJandjProductsPage(page, gate));

    let pagesProcessed = 0;
    const started = Date.now();

    while (
      cursor.phase === "catalog" &&
      pagesProcessed < budget &&
      Date.now() - started < JANDJ_CHUNK_SOFT_DEADLINE_MS
    ) {
      const current: JandjCatalogCursor = cursor;
      const pageNumber = current.nextPage;
      const bodyOption = yield* readPage(pageNumber).pipe(
        ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
      );
      if (Option.isNone(bodyOption)) break;

      const parsed = yield* attempt(`products page ${pageNumber}`, () =>
        parseJandjProductsPage(bodyOption.value, pageNumber),
      );
      pagesProcessed++;

      if (parsed.productCount === 0) {
        if (current.productsProcessed === 0) {
          return yield* Effect.fail(
            new JandjProviderError(
              "empty catalog",
              "J & J Auto Wrecking products.json page 1 returned 0 products",
            ),
          );
        }

        const snapshot = yield* attempt("complete-source quality", () => {
          const result = jandjSnapshot(
            current.donors,
            current.productsWithoutVin,
          );
          validateJandjSnapshot(result);
          return result;
        });

        if (options.onYards) yield* options.onYards([{ ...JANDJ_YARD }]);
        for (
          let offset = 0;
          offset < snapshot.vehicles.length;
          offset += JANDJ_BATCH_SIZE
        ) {
          yield* options.onBatch(
            snapshot.vehicles.slice(offset, offset + JANDJ_BATCH_SIZE),
          );
        }

        const complete = JandjCursor.complete();
        const done: JandjStreamResult = {
          source: "jandj",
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
      }

      if (pageNumber >= JANDJ_MAX_PAGES) {
        return yield* Effect.fail(
          new JandjProviderError(
            "catalog bound",
            `J & J Auto Wrecking exceeded ${JANDJ_MAX_PAGES} product pages without reaching an empty terminal page`,
          ),
        );
      }

      const mergedDonors = yield* attempt(`merge page ${pageNumber}`, () =>
        mergeJandjDonorRecords(current.donors, parsed.donors),
      );

      cursor = yield* attempt(`checkpoint after page ${pageNumber}`, () =>
        JandjCursor.checkpoint({
          source: "jandj",
          version: 1,
          scope: current.scope,
          phase: "catalog",
          nextPage: pageNumber + 1,
          productsProcessed: current.productsProcessed + parsed.productCount,
          productsWithoutVin:
            current.productsWithoutVin + parsed.productsWithoutVin,
          donors: mergedDonors,
        }),
      );
    }

    const paused: JandjStreamResult = {
      source: "jandj",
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
        new JandjProviderError(
          "chunk deadline",
          "Three-minute chunk budget exceeded; resume from the last validated checkpoint",
        ),
    }),
  );
}

export function streamJandjInventory<E, R>(options: JandjOptions<E, R>) {
  return streamJandjInventoryWithRequestGate(options, jandjRequestGate);
}
