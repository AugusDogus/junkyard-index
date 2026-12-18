import { Effect } from "effect";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import { ingestionValidation } from "./ingestion-validation";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import {
  IPullUPullCaProviderError,
  readIPullUPullCaDirectory,
  readIPullUPullCaMakePage,
} from "./ipullupullca-client";
import { IPullUPullCaCursor } from "./ipullupullca-cursor";
import {
  parseIPullUPullCaDirectory,
  parseIPullUPullCaMakePage,
} from "./ipullupullca-parser";
import {
  ipullupullcaSnapshot,
  validateIPullUPullCaSnapshot,
  type IPullUPullCaCanonicalVehicle,
} from "./ipullupullca-transform";
import {
  IPULLUPULLCA_YARD,
  type IPullUPullCaYard,
} from "./ipullupullca-yard-metadata";

const attempt = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new IPullUPullCaProviderError(operation, cause),
  });

export interface IPullUPullCaStreamResult {
  source: "ipullupullca";
  status: "paused" | "complete";
  cursor: IPullUPullCaCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}

export interface IPullUPullCaOptions<E, R> {
  startCursor?: unknown;
  maxPages?: number;
  readDirectory?: () => Effect.Effect<
    string,
    IPullUPullCaProviderError | ProviderNotReadyDeferred
  >;
  readMakePage?: (
    make: string,
  ) => Effect.Effect<
    string,
    IPullUPullCaProviderError | ProviderNotReadyDeferred
  >;
  onBatch: (
    vehicles: IPullUPullCaCanonicalVehicle[],
  ) => Effect.Effect<void, E, R>;
  onYards?: (yards: IPullUPullCaYard[]) => Effect.Effect<void, E, R>;
}

export function streamIPullUPullCaInventory<E, R>(
  options: IPullUPullCaOptions<E, R>,
) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 8;
    if (!Number.isInteger(budget) || budget < 1 || budget > 8)
      return yield* Effect.fail(
        new IPullUPullCaProviderError(
          "chunk budget",
          "Use 1 through 8 native requests",
        ),
      );

    let cursor = yield* attempt("checkpoint", () =>
      IPullUPullCaCursor.parse(
        options.startCursor ?? IPullUPullCaCursor.initial(),
      ),
    );

    const summary: Omit<IPullUPullCaStreamResult, "cursor" | "status"> = {
      source: "ipullupullca",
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

    const readDir = options.readDirectory ?? readIPullUPullCaDirectory;
    const readMake = options.readMakePage ?? readIPullUPullCaMakePage;

    while (cursor.phase !== "complete" && summary.pagesProcessed < budget) {
      const current = cursor;
      if (current.phase === "directory") {
        const raw = yield* readDir();
        summary.pagesProcessed++;
        const directory = yield* attempt("directory", () =>
          parseIPullUPullCaDirectory(raw),
        );
        cursor = yield* attempt("directory checkpoint", () =>
          IPullUPullCaCursor.checkpoint({
            ...current,
            phase: "fetching",
            directory,
            pages: [],
          }),
        );
        continue;
      }

      const nextMake = current.directory.makes[current.pages.length];
      if (!nextMake)
        return yield* Effect.fail(
          new IPullUPullCaProviderError(
            "make prefix",
            "Next directory make is absent",
          ),
        );

      const rawEither = yield* Effect.either(readMake(nextMake));
      if (rawEither._tag === "Left") {
        if (
          rawEither.left instanceof ProviderNotReadyDeferred &&
          summary.pagesProcessed > 0
        ) {
          summary.warnings.push(rawEither.left.message);
          break;
        }
        return yield* Effect.fail(rawEither.left);
      }

      summary.pagesProcessed++;
      const page = yield* attempt("make " + nextMake, () =>
        parseIPullUPullCaMakePage(
          rawEither.right,
          nextMake,
          current.directory.models[nextMake],
        ),
      );
      const pages = [...current.pages, page];

      if (pages.length === current.directory.makes.length) {
        const snapshot = yield* attempt("complete inventory", () => {
          const result = ipullupullcaSnapshot(
            pages.flatMap((entry) => entry.records),
          );
          validateIPullUPullCaSnapshot(result);
          return result;
        });
        if (options.onYards) yield* options.onYards([{ ...IPULLUPULLCA_YARD }]);
        yield* options.onBatch(snapshot.vehicles);
        summary.count = snapshot.vehicles.length;
        summary.accounting = snapshot.accounting;
        summary.observedVins = snapshot.observedVins;
        cursor = IPullUPullCaCursor.checkpoint({
          source: current.source,
          version: current.version,
          scope: current.scope,
          phase: "complete",
        });
      } else {
        cursor = yield* attempt("fetching checkpoint", () =>
          IPullUPullCaCursor.checkpoint({
            ...current,
            pages,
          }),
        );
      }
    }

    return {
      ...summary,
      cursor,
      status:
        cursor.phase === "complete"
          ? ("complete" as const)
          : ("paused" as const),
    };
  }).pipe(
    Effect.timeoutFail({
      duration: "4 minutes",
      onTimeout: () =>
        new IPullUPullCaProviderError(
          "chunk deadline",
          "Four-minute chunk budget exceeded; retain prior checkpoint",
        ),
    }),
  );
}
