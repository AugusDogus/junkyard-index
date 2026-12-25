import {
  ingestionValidation,
  transientRejection,
} from "./ingestion-validation";
import { Effect, Option } from "effect";
import type {
  ConnectorChunkAccounting,
  ConnectorChunkStatus,
} from "./connector-chunk";
import {
  CentralProviderError,
  centralRequestGate,
  fetchCentralPage,
} from "./central-client";
import {
  CentralCursor,
  CentralCursorSchema,
  CENTRAL_MAX_REQUESTS,
  CENTRAL_MAX_RUN_MS,
  centralCensus,
  centralCensusPlan,
  centralClosingControls,
  centralCoverageError,
  type CentralProgress,
} from "./central-cursor";
import { ModelCensus } from "./model-census";
import {
  centralHash,
  type CentralPage,
  type CentralRecord,
  parseCentralDirectory,
  parseCentralModel,
  parseCentralRoot,
} from "./central-parser";
import {
  centralModels,
  centralSnapshot,
  validateCentralSnapshot,
} from "./central-snapshot";
import {
  CENTRAL_MAKES,
  CENTRAL_ORIGIN,
  CENTRAL_ROOT,
  CENTRAL_YARD,
  type CentralYard,
} from "./central-yard-metadata";
import type { CentralCanonicalVehicle } from "./central-transform";
import type { ProviderRequestGate } from "./provider-http-client";
import { ProviderChunkClock } from "./provider-chunk-clock";
import { sharedProviderHostTurn } from "./shared-provider-host";

interface CentralOptions<E, R> {
  startCursor?: CentralCursor;
  /** Terminal cursor of the last accepted, published run; read only when the
   * start cursor has not begun a census yet. */
  previousCursor?: unknown;
  now?: () => number;
  maxPages?: number;
  onBatch: (vehicles: CentralCanonicalVehicle[]) => Effect.Effect<void, E, R>;
  onYards?: (yards: CentralYard[]) => Effect.Effect<void, E, R>;
}
export interface CentralStreamResult {
  source: "central";
  status: ConnectorChunkStatus;
  cursor: CentralCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}
const attempt = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new CentralProviderError({ operation, cause }),
  });
/** Closing drift: the yard changed while it was read, so a fresh crawl
 * later in the day can pass. */
const drift = (message: string) => transientRejection(new Error(message));
const same = (expected: unknown, actual: unknown, label: string) => {
  if (centralHash(expected) !== centralHash(actual))
    throw drift(
      "Closing Central " +
        label +
        " changed; preserve prior inventory and inspect the native graph",
    );
};
/** Native identity of a donor card: VIN, year, title and destination. Stock
 * and photo are optional metadata. */
const identity = ([vin, year, title, , destination]: CentralRecord) =>
  JSON.stringify([vin, year, title, destination]);

/** The page a model's closing re-read leaves in the run. The yard keeps
 * adding donors during a run of hours, so closing may list arrivals and new
 * stock or photo metadata, but must still list every first-read card with the
 * same identity. A closing read listing more cards than its badge then holds
 * the union of both reads, with closing metadata, even when the first read
 * fell short of the page's sticky surplus: Central lists cards before its
 * badges count them, so that surplus can hold earlier arrivals the badge has
 * since caught up with. Such a page is never stored as confirmed (see
 * `ModelCensus.accept`) and still lists more than its badge, so the closing
 * pass keeps its order. A closing read at or below its badge must repeat the
 * first read exactly, so every short page the run confirms repeated. */
function closingPage(
  first: CentralPage,
  closing: CentralPage,
  badge: number,
): CentralPage {
  const listed = new Map<string, number>();
  for (const record of closing.records)
    listed.set(identity(record), (listed.get(identity(record)) ?? 0) + 1);
  for (const record of first.records) {
    const remaining = listed.get(identity(record)) ?? 0;
    const [vin, , , , destination] = record;
    if (remaining === 0)
      throw drift(
        closing.records.some(([other]) => other === vin)
          ? `Closing Central model card for VIN ${vin || "(blank)"} changed its year, title or destination (${destination}); preserve prior inventory and inspect the native graph`
          : `Closing Central model cards lost VIN ${vin || "(blank)"} (${destination}) listed at the first read; preserve prior inventory and inspect the native graph`,
      );
    listed.set(identity(record), remaining - 1);
  }
  if (closing.records.length <= badge)
    same(first.hash, closing.hash, "model cards");
  return closing;
}
function nextUrl(state: CentralProgress): string {
  switch (state.phase) {
    case "root":
      return CENTRAL_ROOT;
    case "directory":
      return CENTRAL_MAKES;
    case "makes": {
      const make = state.makes.find((make) => make.models === null);
      if (!make) throw new Error("Central next published make is missing");
      return CENTRAL_ORIGIN + make.path;
    }
    case "models": {
      const entry = centralModels(state.makes)[state.pages.length];
      if (!entry) throw new Error("Central next published model is missing");
      return CENTRAL_ORIGIN + entry.model.path;
    }
    case "closing": {
      const entry = centralClosingControls(state)[state.closing];
      if (!entry) throw new Error("Central closing native control is missing");
      return entry.url;
    }
  }
}
function advance(state: CentralProgress, raw: string): CentralProgress {
  const next = { ...state, requests: state.requests + 1 };
  switch (state.phase) {
    case "root":
      next.root = parseCentralRoot(raw);
      next.phase = "directory";
      break;
    case "directory":
      next.makes = parseCentralDirectory(raw, "makes").map((make) => ({
        ...make,
        models: null,
      }));
      next.phase = "makes";
      break;
    case "makes": {
      const index = state.makes.findIndex((make) => make.models === null);
      const make = state.makes[index];
      if (!make) throw new Error("Central published make context is missing");
      next.makes = state.makes.map((value, i) =>
        i === index
          ? { ...value, models: parseCentralDirectory(raw, "models", make) }
          : value,
      );
      if (next.makes.every((value) => value.models !== null)) {
        // Carried models before the first due read cost no request.
        next.pages = ModelCensus.carriedRun(centralCensusPlan(next), 0);
        next.phase =
          next.pages.length === centralModels(next.makes).length
            ? "closing"
            : "models";
      }
      break;
    }
    case "models": {
      const entry = centralModels(state.makes)[state.pages.length];
      if (!entry) throw new Error("Central published model context is missing");
      next.pages = [
        ...state.pages,
        parseCentralModel(raw, entry.make, entry.model),
        ...ModelCensus.carriedRun(
          centralCensusPlan(state),
          state.pages.length + 1,
        ),
      ];
      if (next.pages.length === centralModels(state.makes).length)
        next.phase = "closing";
      break;
    }
    case "closing": {
      const entry = centralClosingControls(state)[state.closing];
      if (!entry) throw new Error("Central closing context is missing");
      switch (entry.kind) {
        case "root":
          same(state.root, parseCentralRoot(raw), "official owner");
          break;
        case "directory":
          // Make badges drift between reads (stale cache versions of the
          // directory, arrivals during the run), so closing compares only
          // each make's path and label, in order.
          same(
            state.makes.map(({ path, label }) => ({ path, label })),
            parseCentralDirectory(raw, "makes").map(({ path, label }) => ({
              path,
              label,
            })),
            "make graph",
          );
          break;
        case "model": {
          const first = state.pages[entry.index];
          if (!first) throw new Error("Central closing model page is missing");
          const page = closingPage(
            first,
            parseCentralModel(raw, entry.make, entry.model),
            entry.model.count,
          );
          next.pages = state.pages.map((value, index) =>
            index === entry.index ? page : value,
          );
          break;
        }
      }
      next.closing++;
      break;
    }
  }
  return CentralCursor.checkpoint(next);
}
export function streamCentralInventoryWithRequestGate<E, R>(
  options: CentralOptions<E, R>,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 8;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 8)
      return yield* new CentralProviderError({
        operation: "request budget",
        cause: "Use an integer from 1 to 8 native GETs",
      });
    let cursor = yield* attempt("checkpoint", () =>
      CentralCursorSchema.parse(options.startCursor ?? CentralCursor.initial),
    );
    const summary: CentralStreamResult = {
      source: "central",
      status: "paused",
      cursor,
      count: 0,
      pagesProcessed: 0,
      errors: [],
      warnings: [],
      observedVins: [],
      accounting: {
        recordsProcessed: 0,
        recordsExcluded: 0,
        recordsRejected: 0,
        duplicateVehicles: 0,
      },
    };
    if (cursor.phase === "complete")
      return { ...summary, status: "complete" as const };
    const now = options.now ?? Date.now;
    const assertRunFresh = (state: CentralProgress) => {
      if (state.startedAt === undefined) return;
      const currentNow = now();
      if (state.startedAt - currentNow > 5 * 60_000)
        throw new Error(
          "Run start timestamp is more than 5 minutes in the future, so this checkpoint cannot be trusted; preserve prior inventory and start a fresh crawl",
        );
      if (currentNow - state.startedAt > CENTRAL_MAX_RUN_MS)
        throw new Error(
          "24-hour crawl limit exceeded, so this run's evidence is too old to publish; preserve prior inventory and start a fresh crawl",
        );
    };
    const pending = cursor;
    const begun = yield* attempt("begin census", () =>
      CentralCursor.begin(pending, now(), options.previousCursor),
    );
    cursor = begun.cursor;
    summary.cursor = cursor;
    if (begun.warning) summary.warnings.push(begun.warning);
    yield* attempt("run lifetime", () => assertRunFresh(begun.cursor));
    while (summary.pagesProcessed < budget && cursor.phase !== "complete") {
      const current: CentralProgress = cursor;
      yield* attempt("run lifetime", () => assertRunFresh(current));
      if (current.requests >= CENTRAL_MAX_REQUESTS)
        return yield* new CentralProviderError({
          operation: "request ceiling",
          cause: "1600 native GET limit reached; preserve prior inventory",
        });
      const url = yield* attempt("next control", () => nextUrl(current));
      // The gate runs after the turn releases the shared lane.
      const page = yield* gate(
        fetchCentralPage(url, { deferHttp403: current.phase !== "root" }).pipe(
          sharedProviderHostTurn(url),
        ),
      ).pipe(ProviderChunkClock.unlessDeferred(summary.pagesProcessed > 0));
      if (Option.isNone(page)) break;
      const raw = page.value;
      const advanced: CentralProgress = yield* attempt(
        url,
        (): CentralProgress => advance(current, raw),
      );
      summary.pagesProcessed++;
      if (
        advanced.phase === "closing" &&
        advanced.closing === centralClosingControls(advanced).length
      ) {
        yield* attempt("run lifetime", () => assertRunFresh(advanced));
        const snapshot = yield* attempt("complete native graph", () => {
          const shortfall = centralCoverageError(advanced);
          if (shortfall) throw new Error(shortfall);
          const value = centralSnapshot(advanced.makes, advanced.pages);
          validateCentralSnapshot(value);
          return value;
        });
        summary.accounting = { ...snapshot.accounting };
        summary.count = snapshot.vehicles.length;
        summary.observedVins = [...snapshot.observedVins];
        const census = yield* attempt("close model census", () =>
          centralCensus(advanced),
        );
        summary.warnings = [
          ...summary.warnings,
          "Central quarantines all required VIN/YMM/destination conflicts and preserves rejected valid VIN presence. Badge deltas are snapshot observations; optional metadata is nullable.",
          "Central " + ModelCensus.summary(centralCensusPlan(advanced)),
        ];
        if (options.onYards) yield* options.onYards([{ ...CENTRAL_YARD }]);
        yield* options.onBatch(
          snapshot.vehicles.map((vehicle) => ({ ...vehicle })),
        );
        cursor = { source: "central", version: 1, phase: "complete", census };
      } else cursor = advanced;
    }
    return {
      ...summary,
      cursor,
      status: cursor.phase === "complete" ? "complete" : "paused",
    } satisfies CentralStreamResult;
  }).pipe(
    ProviderChunkClock.deadline({
      duration: "3 minutes",
      onTimeout: () =>
        new CentralProviderError({
          operation: "chunk deadline",
          cause:
            "Three-minute limit exceeded; retain the last validated checkpoint",
        }),
    }),
  );
}
export function streamCentralInventory<E, R>(options: CentralOptions<E, R>) {
  return streamCentralInventoryWithRequestGate(options, centralRequestGate);
}
