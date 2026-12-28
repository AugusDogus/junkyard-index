import { Effect, Option } from "effect";
import {
  AcepickapartProviderError,
  createAcepickapartRequestGate,
  readAcepickapartMakeTable,
  readAcepickapartMakesPage,
} from "./acepickapart-client";
import {
  AcepickapartCursor,
  ACEPICKAPART_MAX_RECORDS,
  type AcepickapartCatalogCursor,
} from "./acepickapart-cursor";
import {
  parseAcepickapartMakeTable,
  parseAcepickapartMakes,
} from "./acepickapart-parser";
import {
  acepickapartSnapshot,
  validateAcepickapartSnapshot,
  type AcepickapartCanonicalVehicle,
} from "./acepickapart-transform";
import {
  ACEPICKAPART_YARD,
  type AcepickapartYard,
} from "./acepickapart-yard-metadata";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import { ingestionValidation } from "./ingestion-validation";
import {
  ProviderChunkClock,
  type ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";

const ACEPICKAPART_BATCH_SIZE = 250;
const ACEPICKAPART_CHUNK_SOFT_DEADLINE_MS = 140_000;

const attempt = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new AcepickapartProviderError(operation, cause),
  });

export interface AcepickapartStreamResult {
  source: "acepickapart";
  status: "paused" | "complete";
  cursor: AcepickapartCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}

export interface AcepickapartOptions<E, R> {
  startCursor?: unknown;
  maxPages?: number;
  readMakesPage?: () => Effect.Effect<
    string,
    AcepickapartProviderError | ProviderNotReadyDeferred
  >;
  readMakeTable?: (
    make: string,
  ) => Effect.Effect<
    string,
    AcepickapartProviderError | ProviderNotReadyDeferred
  >;
  onBatch: (
    vehicles: AcepickapartCanonicalVehicle[],
  ) => Effect.Effect<void, E, R>;
  onYards?: (yards: AcepickapartYard[]) => Effect.Effect<void, E, R>;
}

const emptyAccounting: ConnectorChunkAccounting = {
  recordsProcessed: 0,
  recordsRejected: 0,
  recordsExcluded: 0,
  duplicateVehicles: 0,
};

export function streamAcepickapartInventoryWithRequestGate<E, R>(
  options: AcepickapartOptions<E, R>,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 25;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 60) {
      return yield* Effect.fail(
        new AcepickapartProviderError(
          "chunk size",
          "Use 1 to 60 make pages per durable chunk",
        ),
      );
    }

    let cursor = yield* attempt("checkpoint", () =>
      AcepickapartCursor.parse(
        options.startCursor ?? AcepickapartCursor.initial(),
      ),
    );

    if (cursor.phase === "complete") {
      const done: AcepickapartStreamResult = {
        source: "acepickapart",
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

    const readMakes =
      options.readMakesPage ?? (() => readAcepickapartMakesPage(gate));
    const readMake =
      options.readMakeTable ??
      ((make: string) => readAcepickapartMakeTable(make, gate));

    const started = Date.now();
    let pagesProcessed = 0;

    if (cursor.phase === "makes") {
      const html = yield* readMakes();
      const makes = yield* attempt("parse makes page", () =>
        parseAcepickapartMakes(html),
      );
      pagesProcessed++;
      cursor = yield* attempt("makes checkpoint", () =>
        AcepickapartCursor.checkpoint({
          source: "acepickapart",
          version: 1,
          scope: AcepickapartCursor.scope,
          phase: "catalog",
          makes,
          nextMakeIndex: 0,
          records: [],
        }),
      );
    }

    while (
      cursor.phase === "catalog" &&
      pagesProcessed < budget &&
      Date.now() - started < ACEPICKAPART_CHUNK_SOFT_DEADLINE_MS
    ) {
      const currentCursor: AcepickapartCatalogCursor = cursor;
      const make = currentCursor.makes[currentCursor.nextMakeIndex];
      if (!make) {
        return yield* Effect.fail(
          new AcepickapartProviderError(
            "cursor make index",
            `Missing make at index ${currentCursor.nextMakeIndex}`,
          ),
        );
      }

      const rawHtml = yield* readMake(make).pipe(
        ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
      );

      if (Option.isNone(rawHtml)) {
        break;
      }

      const parsed = yield* attempt(`parse make ${make}`, () =>
        parseAcepickapartMakeTable(rawHtml.value, make),
      );

      const records = [...currentCursor.records, ...parsed];
      if (records.length > ACEPICKAPART_MAX_RECORDS) {
        return yield* Effect.fail(
          new AcepickapartProviderError(
            "catalog bound",
            `Catalog exceeded ${ACEPICKAPART_MAX_RECORDS} records (${records.length})`,
          ),
        );
      }

      pagesProcessed++;
      const nextMakeIndex = currentCursor.nextMakeIndex + 1;

      if (nextMakeIndex >= currentCursor.makes.length) {
        const snapshot = yield* attempt("snapshot validation", () => {
          const result = acepickapartSnapshot(records);
          validateAcepickapartSnapshot(result);
          return result;
        });

        if (options.onYards) {
          yield* options.onYards([ACEPICKAPART_YARD]);
        }

        for (
          let i = 0;
          i < snapshot.vehicles.length;
          i += ACEPICKAPART_BATCH_SIZE
        ) {
          yield* options.onBatch(
            snapshot.vehicles.slice(i, i + ACEPICKAPART_BATCH_SIZE),
          );
        }

        const done: AcepickapartStreamResult = {
          source: "acepickapart",
          status: "complete",
          cursor: AcepickapartCursor.complete(),
          count: snapshot.vehicles.length,
          pagesProcessed,
          errors: [],
          warnings: [],
          observedVins: snapshot.observedVins,
          accounting: snapshot.accounting,
        };
        return done;
      }

      cursor = yield* attempt("catalog checkpoint", () =>
        AcepickapartCursor.checkpoint({
          source: "acepickapart",
          version: 1,
          scope: AcepickapartCursor.scope,
          phase: "catalog",
          makes: currentCursor.makes,
          nextMakeIndex,
          records,
        }),
      );
    }

    const paused: AcepickapartStreamResult = {
      source: "acepickapart",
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
        new AcepickapartProviderError(
          "chunk deadline",
          "Three-minute chunk budget exceeded; retain the previous checkpoint",
        ),
    }),
  );
}

export function streamAcepickapartInventory<E, R>(
  options: AcepickapartOptions<E, R>,
) {
  return streamAcepickapartInventoryWithRequestGate(
    options,
    createAcepickapartRequestGate(),
  );
}
