import { Effect } from "effect";
import {
  CfpickandpayProviderError,
  readCfpickandpayInventoryPage,
} from "./cfpickandpay-client";
import { CfpickandpayCursor } from "./cfpickandpay-cursor";
import { parseCfpickandpayInventoryHtml } from "./cfpickandpay-parser";
import {
  cfpickandpaySnapshot,
  validateCfpickandpaySnapshot,
  type CfpickandpayCanonicalVehicle,
} from "./cfpickandpay-transform";
import {
  CFPICKANDPAY_YARD,
  type CfpickandpayYard,
} from "./cfpickandpay-yard-metadata";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import { ingestionValidation } from "./ingestion-validation";
import type { ProviderNotReadyDeferred } from "./provider-chunk-clock";

const attempt = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new CfpickandpayProviderError(operation, cause),
  });

export interface CfpickandpayStreamResult {
  source: "cfpickandpay";
  status: "complete";
  cursor: CfpickandpayCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}

export interface CfpickandpayOptions<E, R> {
  startCursor?: unknown;
  maxPages?: number;
  readPage?: () => Effect.Effect<
    string,
    CfpickandpayProviderError | ProviderNotReadyDeferred
  >;
  onBatch: (
    vehicles: CfpickandpayCanonicalVehicle[],
  ) => Effect.Effect<void, E, R>;
  onYards?: (yards: CfpickandpayYard[]) => Effect.Effect<void, E, R>;
}

export function streamCfpickandpayInventory<E, R>(
  options: CfpickandpayOptions<E, R>,
) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 1;
    if (!Number.isInteger(budget) || budget < 1 || budget > 1)
      return yield* Effect.fail(
        new CfpickandpayProviderError(
          "chunk budget",
          "Atomic Central Florida Pick & Pay census requires exactly 1 native GET request",
        ),
      );

    const cursor = yield* attempt("checkpoint", () =>
      CfpickandpayCursor.parse(
        options.startCursor ?? CfpickandpayCursor.initial(),
      ),
    );

    if (cursor.phase === "complete") {
      return {
        source: "cfpickandpay" as const,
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

    const readPage = options.readPage ?? readCfpickandpayInventoryPage;
    const html = yield* readPage();

    const snapshot = yield* attempt("inventory page", () => {
      const records = parseCfpickandpayInventoryHtml(html);
      const result = cfpickandpaySnapshot(records);
      validateCfpickandpaySnapshot(result);
      return result;
    });

    if (options.onYards) yield* options.onYards([{ ...CFPICKANDPAY_YARD }]);
    yield* options.onBatch(snapshot.vehicles);

    const complete = CfpickandpayCursor.checkpoint({
      source: cursor.source,
      version: cursor.version,
      scope: cursor.scope,
      phase: "complete",
    });

    return {
      source: "cfpickandpay" as const,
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
        new CfpickandpayProviderError(
          "chunk deadline",
          "Two-minute atomic census budget exceeded; retry from pending checkpoint",
        ),
    }),
  );
}
