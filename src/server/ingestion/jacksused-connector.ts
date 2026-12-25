import { Effect, Option } from "effect";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import { ingestionValidation } from "./ingestion-validation";
import {
  JacksusedProviderError,
  jacksusedRequestGate,
  readJacksusedPage,
} from "./jacksused-client";
import {
  JacksusedCursor,
  type JacksusedCatalogCursor,
} from "./jacksused-cursor";
import { parseJacksusedPage } from "./jacksused-parser";
import {
  jacksusedSnapshot,
  validateJacksusedSnapshot,
  type JacksusedCanonicalVehicle,
} from "./jacksused-transform";
import {
  JACKSUSED_PAGE_SIZE,
  JACKSUSED_YARD,
  type JacksusedYard,
} from "./jacksused-yard-metadata";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";

const JACKSUSED_BATCH_SIZE = 250;
const JACKSUSED_CHUNK_SOFT_DEADLINE_MS = 140_000;

const attempt = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new JacksusedProviderError(operation, cause),
  });

export interface JacksusedStreamResult {
  source: "jacksused";
  status: "paused" | "complete";
  cursor: JacksusedCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}

export interface JacksusedOptions<E, R> {
  startCursor?: unknown;
  maxPages?: number;
  readPage?: (
    page: number,
  ) => Effect.Effect<string, JacksusedProviderError | ProviderNotReadyDeferred>;
  onBatch: (
    vehicles: JacksusedCanonicalVehicle[],
  ) => Effect.Effect<void, E, R>;
  onYards?: (yards: JacksusedYard[]) => Effect.Effect<void, E, R>;
}

const emptyAccounting: ConnectorChunkAccounting = {
  recordsProcessed: 0,
  recordsRejected: 0,
  recordsExcluded: 0,
  duplicateVehicles: 0,
};

export function streamJacksusedInventoryWithRequestGate<E, R>(
  options: JacksusedOptions<E, R>,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 15;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 30) {
      return yield* Effect.fail(
        new JacksusedProviderError(
          "chunk size",
          "Use 1 to 30 catalog pages per durable chunk",
        ),
      );
    }

    let cursor = yield* attempt("checkpoint", () =>
      JacksusedCursor.parse(options.startCursor ?? JacksusedCursor.initial()),
    );

    if (cursor.phase === "complete") {
      const done: JacksusedStreamResult = {
        source: "jacksused",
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
      options.readPage ?? ((page: number) => readJacksusedPage(page, gate));

    const started = Date.now();
    let pagesProcessed = 0;

    while (
      cursor.phase === "catalog" &&
      pagesProcessed < budget &&
      Date.now() - started < JACKSUSED_CHUNK_SOFT_DEADLINE_MS
    ) {
      const currentCursor: JacksusedCatalogCursor = cursor;
      const page = currentCursor.nextPage;
      const rawJson = yield* readPage(page).pipe(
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
        parseJacksusedPage(rawJson.value, page),
      );

      if (
        currentCursor.expectedTotal !== null &&
        parsed.total !== currentCursor.expectedTotal
      ) {
        return yield* Effect.fail(
          new JacksusedProviderError(
            `page ${page} catalog drift`,
            `Advertised count changed mid-census from ${currentCursor.expectedTotal} to ${parsed.total}`,
          ),
        );
      }

      const existingIds = new Set(currentCursor.records.map((r) => r.id));
      for (const rec of parsed.records) {
        if (existingIds.has(rec.id)) {
          return yield* Effect.fail(
            new JacksusedProviderError(
              `page ${page} overlap`,
              `Vehicle id ${rec.id} repeated across pages during census`,
            ),
          );
        }
        existingIds.add(rec.id);
      }

      const combinedRecords = [...currentCursor.records, ...parsed.records];
      const totalPages = Math.ceil(parsed.total / JACKSUSED_PAGE_SIZE);
      pagesProcessed++;

      if (page < totalPages) {
        cursor = yield* attempt(`checkpoint page ${page}`, () =>
          JacksusedCursor.checkpoint({
            source: "jacksused",
            version: 1,
            scope: JacksusedCursor.scope,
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
          new JacksusedProviderError(
            "complete census count",
            `Collected ${combinedRecords.length} records across ${totalPages} pages; expected ${parsed.total}`,
          ),
        );
      }

      const snapshot = yield* attempt("transform", () =>
        jacksusedSnapshot(combinedRecords),
      );
      yield* attempt("validate", () => validateJacksusedSnapshot(snapshot));

      if (options.onYards) {
        yield* options.onYards([JACKSUSED_YARD]);
      }
      for (let i = 0; i < snapshot.vehicles.length; i += JACKSUSED_BATCH_SIZE) {
        yield* options.onBatch(
          snapshot.vehicles.slice(i, i + JACKSUSED_BATCH_SIZE),
        );
      }

      const completeCursor = yield* attempt("complete checkpoint", () =>
        JacksusedCursor.complete(),
      );
      const finished: JacksusedStreamResult = {
        source: "jacksused",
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

    const paused: JacksusedStreamResult = {
      source: "jacksused",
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
        new JacksusedProviderError(
          "chunk deadline",
          "Three-minute chunk budget exceeded; retain the previous checkpoint",
        ),
    }),
  );
}

export function streamJacksusedInventory<E, R>(options: JacksusedOptions<E, R>) {
  return streamJacksusedInventoryWithRequestGate(options, jacksusedRequestGate);
}
