import { Duration, Effect, Option } from "effect";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import { AlliedContract, type AlliedYard } from "./allied-contract";
import {
  AlliedCursor,
  ALLIED_MAX_REQUESTS,
  ALLIED_MAX_TOTAL_BYTES,
} from "./allied-cursor";
import {
  acquireAlliedBrowser,
  ALLIED_MAX_BODY_BYTES,
  ALLIED_REQUEST_GAP_MS,
  ALLIED_REQUEST_TIMEOUT_MS,
  alliedProxyTransport,
  alliedRequestGate,
  alliedSessions,
  readAlliedPage,
} from "./allied-client";
import type {
  BrowserSessions,
  LazyDocumentTransport,
} from "./document-transport";
import { Config } from "./context";
import {
  alliedCountWarnings,
  alliedNextUrl,
  alliedAdvance,
} from "./allied-traversal";
import { AlliedResult, type AlliedError } from "./allied-result";
import { alliedSnapshot, validateAlliedSnapshot } from "./allied-snapshot";
import type { AlliedCanonicalVehicle } from "./allied-transform";
import { ALLIED_UNREACHABLE_MODEL_ROUTES } from "./allied-configuration";
import { IisModelRoute } from "./iis-model-route";
import { validationRejection } from "./ingestion-validation";
import {
  PROVIDER_CHUNK_WALL_LIMIT,
  ProviderChunkClock,
  type ProviderChunkDeferral,
} from "./provider-chunk-clock";
import { sharedProviderHostTurn } from "./shared-provider-host";

/** Remaining chunk work required before starting another page after page 1:
 * one full request/body timeout (45 s), the serial pacing gap (2 s), and 5 s
 * for checkpoint validation and emission so the chunk pauses cleanly inside
 * `PROVIDER_CHUNK_WALL_LIMIT` (180 s). */
export const ALLIED_PAGE_WORK_BUDGET_MS =
  ALLIED_REQUEST_TIMEOUT_MS + ALLIED_REQUEST_GAP_MS + 5_000;

export interface AlliedOptions<E, R> {
  contract: AlliedContract;
  previousUniqueInventory: number | null;
  startCursor?: unknown;
  maxPages?: number;
  /** Inject a complete bounded owned HTTP200 document, or a saved test fixture.
   * Supplying a reader keeps pure saved replay independent from live transport. */
  readPage: (
    url: string,
  ) => Effect.Effect<string, AlliedError | ProviderChunkDeferral>;
  onBatch: (vehicles: AlliedCanonicalVehicle[]) => Effect.Effect<void, E, R>;
  onYards?: (yards: AlliedYard[]) => Effect.Effect<void, E, R>;
}
export interface AlliedStreamResult {
  source: "allied";
  status: "paused" | "complete";
  cursor: AlliedCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}
const unwrap = <T>(result: import("./allied-result").AlliedResult<T>) =>
  result.ok ? Effect.succeed(result.value) : Effect.fail(result.error);

export function streamAlliedInventory<E, R>(options: AlliedOptions<E, R>) {
  return Effect.gen(function* () {
    const contract = yield* unwrap(AlliedContract.parse(options.contract));
    const budget = options.maxPages ?? 4;
    if (
      !Number.isSafeInteger(budget) ||
      budget < 1 ||
      budget > 4 ||
      (options.previousUniqueInventory !== null &&
        (!Number.isSafeInteger(options.previousUniqueInventory) ||
          options.previousUniqueInventory < 0))
    )
      return yield* Effect.fail(
        AlliedResult.error(
          "run options",
          "Use a request budget from 1 to 4 and a nonnegative previous complete inventory count",
        ),
      );
    let cursor = yield* unwrap(
      AlliedCursor.parse(
        options.startCursor ?? AlliedCursor.initial(contract),
        contract,
      ),
    );
    const summary: AlliedStreamResult = {
      source: "allied",
      cursor,
      status: "paused",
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
    while (cursor.phase !== "complete") {
      if (cursor.phase === "ready") {
        const coverage = IisModelRoute.coverage(
          cursor.menus,
          cursor.pages,
          ALLIED_UNREACHABLE_MODEL_ROUTES,
        );
        if (!coverage.ok)
          return yield* Effect.fail(
            validationRejection(
              AlliedResult.error("advertised model coverage", coverage.detail),
            ),
          );
        const snapshot = alliedSnapshot(
          cursor.pages,
          cursor.arrivals,
          cursor.menus,
          contract,
        );
        yield* unwrap(
          validateAlliedSnapshot(
            snapshot,
            contract,
            options.previousUniqueInventory,
          ),
        );
        if (options.onYards) yield* options.onYards([{ ...contract.yard }]);
        yield* options.onBatch(
          snapshot.vehicles.map((vehicle) => ({ ...vehicle })),
        );
        summary.count = snapshot.vehicles.length;
        summary.accounting = snapshot.accounting;
        summary.observedVins = snapshot.observedVins;
        summary.warnings = [
          `Allied skipped ${snapshot.accounting.recordsExcluded} records with nonstandard stock codes, outside the rejection denominator. ${snapshot.accounting.recordsRejected} normal-stock observations were rejected.`,
          ...alliedCountWarnings(cursor),
          ...coverage.value.warnings,
        ];
        cursor = yield* unwrap(
          AlliedCursor.checkpoint(
            {
              source: "allied",
              version: 1,
              scope: cursor.scope,
              requests: cursor.requests,
              bytes: cursor.bytes,
              phase: "complete",
            },
            contract,
          ),
        );
      } else {
        if (summary.pagesProcessed >= budget) break;
        if (
          summary.pagesProcessed > 0 &&
          !(yield* ProviderChunkClock.workFits(ALLIED_PAGE_WORK_BUDGET_MS))
        )
          break;
        if (
          cursor.requests >= ALLIED_MAX_REQUESTS ||
          cursor.bytes > ALLIED_MAX_TOTAL_BYTES - ALLIED_MAX_BODY_BYTES
        )
          return yield* Effect.fail(
            AlliedResult.error(
              "whole-run budget",
              "Native graph is incomplete and the run reached 1024 requests or has less than the 2 MiB maximum document allowance remaining within 128 MiB; retain the last validated checkpoint",
            ),
          );
        const url = yield* unwrap(alliedNextUrl(cursor));
        const page = yield* options
          .readPage(url)
          .pipe(
            sharedProviderHostTurn(url),
            ProviderChunkClock.unlessDeferred(summary.pagesProcessed > 0),
          );
        if (Option.isNone(page)) break;
        const raw = page.value;
        cursor = yield* unwrap(alliedAdvance(cursor, raw, contract));
        summary.pagesProcessed++;
      }
    }
    return {
      ...summary,
      cursor,
      status: cursor.phase === "complete" ? "complete" : "paused",
    } satisfies AlliedStreamResult;
  }).pipe(
    ProviderChunkClock.deadline({
      duration: PROVIDER_CHUNK_WALL_LIMIT,
      onTimeout: () =>
        AlliedResult.error(
          "chunk deadline",
          `${Duration.format(PROVIDER_CHUNK_WALL_LIMIT)} limit exceeded; retain the last validated checkpoint`,
        ),
    }),
  );
}

/** Reads every document through `transport`. Its session lease is taken
 * before the first shared host turn, so no turn holder waits for it; a busy
 * lease or plan, or a spent Kernel cap, defers the chunk instead of failing
 * it. */
export function streamAlliedInventoryWithTransport<E, R>(
  options: Omit<AlliedOptions<E, R>, "readPage">,
  transport: LazyDocumentTransport,
) {
  return Effect.gen(function* () {
    yield* transport.lease.pipe(
      ProviderChunkClock.wrapFailure((cause) =>
        AlliedResult.error("browser session lease", cause.message),
      ),
    );
    return yield* streamAlliedInventory({
      ...options,
      readPage: (url) => readAlliedPage(url, alliedRequestGate, transport),
    });
  });
}

/** At most one browser session per chunk from `sessions`, opened by the
 * first request and stopped when the chunk ends. */
export function streamAlliedInventoryThroughBrowser<E, R>(
  options: Omit<AlliedOptions<E, R>, "readPage">,
  sessions: BrowserSessions,
) {
  return Effect.scoped(
    acquireAlliedBrowser(sessions).pipe(
      Effect.flatMap((transport) =>
        streamAlliedInventoryWithTransport(options, transport),
      ),
    ),
  );
}

/** Live-capable driver: routes through the opt-in residential HTTP proxy when
 * `INGESTION_PROXY_URL` is configured (zero remote browser sessions), and falls
 * back to Allied's browser provider in `BROWSER_PROVIDERS` when unset.
 * Registration and qualification remain caller-owned. Tests use the injected
 * reader above. */
export function streamAlliedInventoryFromProvider<E, R>(
  options: Omit<AlliedOptions<E, R>, "readPage">,
) {
  return Effect.gen(function* () {
    const config = yield* Config;
    const proxyUrl = config.ingestionProxyUrl?.trim();
    if (proxyUrl) {
      return yield* streamAlliedInventoryWithTransport(
        options,
        alliedProxyTransport(proxyUrl),
      );
    }
    const sessions = yield* alliedSessions;
    return yield* streamAlliedInventoryThroughBrowser(options, sessions);
  });
}
