import { Effect } from "effect";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import { ingestionValidation } from "./ingestion-validation";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import {
  StandardupicProviderError,
  readStandardupicCsv,
  readStandardupicPage,
} from "./standardupic-client";
import { StandardupicCursor } from "./standardupic-cursor";
import {
  parseStandardupicCsv,
  parseStandardupicPage,
} from "./standardupic-parser";
import {
  standardupicSnapshot,
  validateStandardupicSnapshot,
  type StandardupicCanonicalVehicle,
} from "./standardupic-transform";
import {
  STANDARDUPIC_PUBLISHED_CSV_URL,
  STANDARDUPIC_YARD,
  type StandardupicYard,
} from "./standardupic-yard-metadata";

const attempt = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new StandardupicProviderError(operation, cause),
  });

export interface StandardupicStreamResult {
  source: "standardupic";
  status: "complete";
  cursor: StandardupicCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}

export interface StandardupicOptions<E, R> {
  startCursor?: unknown;
  maxPages?: number;
  readPage?: () => Effect.Effect<
    string,
    StandardupicProviderError | ProviderNotReadyDeferred
  >;
  readCsv?: (
    csvUrl: string,
  ) => Effect.Effect<
    string,
    StandardupicProviderError | ProviderNotReadyDeferred
  >;
  onBatch: (
    vehicles: StandardupicCanonicalVehicle[],
  ) => Effect.Effect<void, E, R>;
  onYards?: (yards: StandardupicYard[]) => Effect.Effect<void, E, R>;
}

export function streamStandardupicInventory<E, R>(
  options: StandardupicOptions<E, R>,
) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 2;
    if (!Number.isInteger(budget) || budget < 2 || budget > 2)
      return yield* Effect.fail(
        new StandardupicProviderError(
          "chunk budget",
          "Atomic UPIC census requires exactly 2 native GET requests",
        ),
      );

    const cursor = yield* attempt("checkpoint", () =>
      StandardupicCursor.parse(
        options.startCursor ?? StandardupicCursor.initial(),
      ),
    );

    if (cursor.phase === "complete") {
      return {
        source: "standardupic" as const,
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

    const readPage = options.readPage ?? readStandardupicPage;
    const readCsv = options.readCsv ?? readStandardupicCsv;
    const warnings: string[] = [];

    let csvUrl = STANDARDUPIC_PUBLISHED_CSV_URL;
    let pagesProcessed = 1;
    const pageEither = yield* Effect.either(readPage());
    if (pageEither._tag === "Right") {
      const parsed = yield* attempt("inventory page", () =>
        parseStandardupicPage(pageEither.right),
      );
      csvUrl = parsed.csvUrl;
      pagesProcessed = 2;
    } else if (pageEither.left instanceof ProviderNotReadyDeferred) {
      // Non-North-American container egress POPs (e.g. del01) may get HTTP 403
      // from the WordPress marketing page while the published Google Sheets CSV
      // remains globally reachable. Fall back to the verified published sheet URL.
      warnings.push(
        `Standard Auto Wreckers inventory page deferred (${pageEither.left.detail}); reading verified published UPIC CSV.`,
      );
    } else {
      return yield* Effect.fail(pageEither.left);
    }

    const csvText = yield* readCsv(csvUrl);

    const snapshot = yield* attempt("published CSV", () => {
      const records = parseStandardupicCsv(csvText);
      const result = standardupicSnapshot(records);
      validateStandardupicSnapshot(result);
      return result;
    });

    if (options.onYards) yield* options.onYards([{ ...STANDARDUPIC_YARD }]);
    yield* options.onBatch(snapshot.vehicles);

    const complete = StandardupicCursor.checkpoint({
      source: cursor.source,
      version: cursor.version,
      scope: cursor.scope,
      phase: "complete",
    });

    return {
      source: "standardupic" as const,
      status: "complete" as const,
      cursor: complete,
      count: snapshot.vehicles.length,
      pagesProcessed,
      errors: [],
      warnings,
      observedVins: snapshot.observedVins,
      accounting: snapshot.accounting,
    };
  }).pipe(
    Effect.timeoutFail({
      duration: "2 minutes",
      onTimeout: () =>
        new StandardupicProviderError(
          "chunk deadline",
          "Two-minute atomic census budget exceeded; retry from pending checkpoint",
        ),
    }),
  );
}
