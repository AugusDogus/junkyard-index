import { Effect } from "effect";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import { ingestionValidation } from "./ingestion-validation";
import type { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import {
  Route34ProviderError,
  readRoute34InventoryPage,
} from "./route34-client";
import { Route34Cursor } from "./route34-cursor";
import { parseRoute34InventoryHtml } from "./route34-parser";
import {
  route34Snapshot,
  validateRoute34Snapshot,
  type Route34CanonicalVehicle,
} from "./route34-transform";
import { ROUTE34_YARD, type Route34Yard } from "./route34-yard-metadata";

const attempt = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new Route34ProviderError(operation, cause),
  });

export interface Route34StreamResult {
  source: "route34";
  status: "complete";
  cursor: Route34Cursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}

export interface Route34Options<E, R> {
  startCursor?: unknown;
  maxPages?: number;
  readPage?: () => Effect.Effect<
    string,
    Route34ProviderError | ProviderNotReadyDeferred
  >;
  onBatch: (vehicles: Route34CanonicalVehicle[]) => Effect.Effect<void, E, R>;
  onYards?: (yards: Route34Yard[]) => Effect.Effect<void, E, R>;
}

export function streamRoute34Inventory<E, R>(options: Route34Options<E, R>) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 1;
    if (!Number.isInteger(budget) || budget < 1 || budget > 1)
      return yield* Effect.fail(
        new Route34ProviderError(
          "chunk budget",
          "Atomic Route 34 U-PULL-M census requires exactly 1 native GET request",
        ),
      );

    const cursor = yield* attempt("checkpoint", () =>
      Route34Cursor.parse(options.startCursor ?? Route34Cursor.initial()),
    );

    if (cursor.phase === "complete") {
      return {
        source: "route34" as const,
        status: "complete" as const,
        cursor,
        count: 0,
        pagesProcessed: 0,
        errors: [],
        warnings: [],
        observedVins: [],
        accounting: {
          recordsProcessed: 0,
          recordsRejected: 0,
          recordsExcluded: 0,
          duplicateVehicles: 0,
        },
      };
    }

    const readPage = options.readPage ?? readRoute34InventoryPage;
    const html = yield* readPage();

    const snapshot = yield* attempt("inventory page", () => {
      const records = parseRoute34InventoryHtml(html);
      const result = route34Snapshot(records);
      validateRoute34Snapshot(result);
      return result;
    });

    if (options.onYards) yield* options.onYards([{ ...ROUTE34_YARD }]);
    yield* options.onBatch(snapshot.vehicles);

    const complete = Route34Cursor.checkpoint({
      source: cursor.source,
      version: cursor.version,
      scope: cursor.scope,
      phase: "complete",
    });

    return {
      source: "route34" as const,
      status: "complete" as const,
      cursor: complete,
      count: snapshot.vehicles.length,
      pagesProcessed: 1,
      errors: [],
      warnings: [],
      observedVins: snapshot.observedVins,
      accounting: snapshot.accounting,
    };
  }).pipe(
    Effect.timeoutFail({
      duration: "2 minutes",
      onTimeout: () =>
        new Route34ProviderError(
          "chunk deadline",
          "Two-minute atomic census budget exceeded; retry from pending checkpoint",
        ),
    }),
  );
}
