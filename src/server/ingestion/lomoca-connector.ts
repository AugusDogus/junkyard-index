import { Effect, Option } from "effect";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import { ingestionValidation } from "./ingestion-validation";
import {
  LomocaProviderError,
  lomocaRequestGate,
  readLomocaRestNonce,
  readLomocaSearchPage,
} from "./lomoca-client";
import { LomocaCursor, type LomocaCatalogCursor } from "./lomoca-cursor";
import { parseLomocaSearchPage } from "./lomoca-parser";
import {
  lomocaSnapshot,
  validateLomocaSnapshot,
  type LomocaCanonicalVehicle,
} from "./lomoca-transform";
import {
  LOMOCA_PAGE_SIZE,
  LOMOCA_YARD,
  type LomocaYard,
} from "./lomoca-yard-metadata";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";

const LOMOCA_BATCH_SIZE = 250;
const LOMOCA_CHUNK_SOFT_DEADLINE_MS = 140_000;

const attempt = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new LomocaProviderError(operation, cause),
  });

export interface LomocaStreamResult {
  source: "lomoca";
  status: "paused" | "complete";
  cursor: LomocaCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}

export interface LomocaOptions<E, R> {
  startCursor?: unknown;
  maxPages?: number;
  readRestNonce?: () => Effect.Effect<
    string,
    LomocaProviderError | ProviderNotReadyDeferred
  >;
  readPage?: (
    page: number,
    nonce: string,
  ) => Effect.Effect<string, LomocaProviderError | ProviderNotReadyDeferred>;
  onBatch: (
    vehicles: LomocaCanonicalVehicle[],
  ) => Effect.Effect<void, E, R>;
  onYards?: (yards: LomocaYard[]) => Effect.Effect<void, E, R>;
}

const emptyAccounting: ConnectorChunkAccounting = {
  recordsProcessed: 0,
  recordsRejected: 0,
  recordsExcluded: 0,
  duplicateVehicles: 0,
};

export function streamLomocaInventoryWithRequestGate<E, R>(
  options: LomocaOptions<E, R>,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 15;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 30) {
      return yield* Effect.fail(
        new LomocaProviderError(
          "chunk size",
          "Use 1 to 30 catalog pages per durable chunk",
        ),
      );
    }

    let cursor = yield* attempt("checkpoint", () =>
      LomocaCursor.parse(options.startCursor ?? LomocaCursor.initial()),
    );

    if (cursor.phase === "complete") {
      const done: LomocaStreamResult = {
        source: "lomoca",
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

    const readNonce =
      options.readRestNonce ?? (() => readLomocaRestNonce(gate));
    const readPage =
      options.readPage ??
      ((page: number, nonce: string) => readLomocaSearchPage(page, nonce, gate));

    const started = Date.now();
    const nonce = yield* readNonce();

    let pagesProcessed = 0;

    while (
      cursor.phase === "catalog" &&
      pagesProcessed < budget &&
      Date.now() - started < LOMOCA_CHUNK_SOFT_DEADLINE_MS
    ) {
      const currentCursor: LomocaCatalogCursor = cursor;
      const page = currentCursor.nextPage;
      const rawJson = yield* readPage(page, nonce).pipe(
        Effect.catchIf(
          (err): err is ProviderNotReadyDeferred =>
            err instanceof ProviderNotReadyDeferred,
          (deferred) =>
            pagesProcessed > 0
              ? Effect.succeed(Option.none<string>())
              : Effect.fail(deferred),
        ),
        Effect.map((value) =>
          typeof value === "string" ? Option.some(value) : value,
        ),
      );

      if (Option.isNone(rawJson)) {
        break;
      }

      const parsed = yield* attempt(`parse page ${page}`, () =>
        parseLomocaSearchPage(rawJson.value, page),
      );

      if (
        currentCursor.expectedTotal !== null &&
        parsed.total !== currentCursor.expectedTotal
      ) {
        return yield* Effect.fail(
          new LomocaProviderError(
            `page ${page} catalog drift`,
            `Advertised total changed mid-census from ${currentCursor.expectedTotal} to ${parsed.total}`,
          ),
        );
      }

      const existingIds = new Set(currentCursor.records.map((r) => r.id));
      for (const rec of parsed.records) {
        if (existingIds.has(rec.id)) {
          return yield* Effect.fail(
            new LomocaProviderError(
              `page ${page} overlap`,
              `Listing id ${rec.id} repeated across pages during census`,
            ),
          );
        }
        existingIds.add(rec.id);
      }

      const combinedRecords = [...currentCursor.records, ...parsed.records];
      const totalPages = Math.ceil(parsed.total / LOMOCA_PAGE_SIZE);
      pagesProcessed++;

      if (page < totalPages) {
        cursor = yield* attempt(`checkpoint page ${page}`, () =>
          LomocaCursor.checkpoint({
            source: "lomoca",
            version: 1,
            scope: LomocaCursor.scope,
            phase: "catalog",
            nextPage: page + 1,
            expectedTotal: parsed.total,
            records: combinedRecords,
          }),
        );
        continue;
      }

      if (combinedRecords.length !== parsed.total) {
        return yield* Effect.fail(
          new LomocaProviderError(
            "complete census count",
            `Collected ${combinedRecords.length} records across ${totalPages} pages; expected ${parsed.total}`,
          ),
        );
      }

      const snapshot = yield* attempt("transform", () =>
        lomocaSnapshot(combinedRecords),
      );
      yield* attempt("validate", () => validateLomocaSnapshot(snapshot));

      if (options.onYards) {
        yield* options.onYards([LOMOCA_YARD]);
      }
      for (let i = 0; i < snapshot.vehicles.length; i += LOMOCA_BATCH_SIZE) {
        yield* options.onBatch(
          snapshot.vehicles.slice(i, i + LOMOCA_BATCH_SIZE),
        );
      }

      const completeCursor = yield* attempt("complete checkpoint", () =>
        LomocaCursor.complete(),
      );
      const finished: LomocaStreamResult = {
        source: "lomoca",
        status: "complete",
        cursor: completeCursor,
        count: snapshot.vehicles.length,
        pagesProcessed,
        errors: [],
        warnings: [],
        observedVins: snapshot.observedVins,
        accounting: snapshot.accounting,
      };
      return finished;
    }

    const paused: LomocaStreamResult = {
      source: "lomoca",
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
        new LomocaProviderError(
          "chunk deadline",
          "Three-minute chunk budget exceeded; retain the previous checkpoint",
        ),
    }),
  );
}

export function streamLomocaInventory<E, R>(options: LomocaOptions<E, R>) {
  return streamLomocaInventoryWithRequestGate(options, lomocaRequestGate);
}
