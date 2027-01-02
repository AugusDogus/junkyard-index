import { Duration, Effect, Either, Option } from "effect";
import {
  PROVIDER_CHUNK_WALL_LIMIT,
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { z } from "zod";
import {
  fetchAndParseHollanderstoresPage,
  HOLLANDERSTORES_REQUEST_CONCURRENCY,
  hollanderstoresAttempt,
  hollanderstoresSeed,
  HollanderstoresProviderError,
  type HollanderstoresRequestError,
} from "./hollanderstores-client";
import {
  HollanderstoresCursor,
  hollanderstoresMissing,
  type HollanderstoresPreservedYard,
  type HollanderstoresState,
} from "./hollanderstores-cursor";
import {
  parseHollanderstoresRoster,
  HollanderstoresPageSchema,
  type HollanderstoresRosterSlice,
} from "./hollanderstores-parser";
import {
  hollanderstoresPreservedReason,
  hollanderstoresSnapshot,
  type HollanderstoresVehicle,
} from "./hollanderstores-snapshot";
import {
  HOLLANDERSTORES_YARDS,
  hollanderstoresIsSoloYard,
  type HollanderstoresYard,
} from "./hollanderstores-yard-metadata";

export const HOLLANDERSTORES_CHUNK_CONCURRENCY =
  HOLLANDERSTORES_REQUEST_CONCURRENCY;
/**
 * Chunk wall deadline inside the 240 s Cloudflare `CONTAINER_CHUNK_TIMEOUT`,
 * leaving 60 s of headroom for container startup, cursor hydration, checkpoint
 * compression/upload, and response delivery.
 */
export const HOLLANDERSTORES_CHUNK_WALL_LIMIT = PROVIDER_CHUNK_WALL_LIMIT;
import type { ConnectorChunkAccounting } from "./connector-chunk";
import { hollanderstoresCensusError } from "./hollanderstores-census";
import {
  HOLLANDERSTORES_MAX_REQUESTS,
  HOLLANDERSTORES_MAX_ROWS,
} from "./hollanderstores-limits";

/**
 * How long one census may run, from its first opening request, before it is
 * abandoned. Raised from three hours to eight hours on 2026-12-21: sharing
 * Cloudflare's solo LARGE_SOURCES lane spreads ~60m of active Hollander work
 * across >3h wall-clock time, so censuses expired right before finishing and
 * burned retries. Per-yard drift checks still keep a yard's prior inventory
 * when it changes while the census reads it.
 */
export const HOLLANDERSTORES_CENSUS_LIFETIME_MS = 8 * 60 * 60 * 1000;

/**
 * Consecutive initial opening read failures (with zero healthy yards opened)
 * before failing closed on a platform-wide Hollander outage or IP block.
 */
export const HOLLANDERSTORES_OPENING_CIRCUIT_BREAKER = 5;

/**
 * Maximum fraction of yards allowed to fail reading (opening or closing HTTP,
 * timeout, or parse failures) before treating the run as a systemic outage and
 * failing closed with zero published inventory.
 */
export const HOLLANDERSTORES_MAX_READ_FAILURE_RATIO = 0.5;
const HOLLANDERSTORES_MAX_READ_FAILURES = Math.floor(
  HOLLANDERSTORES_YARDS.length * HOLLANDERSTORES_MAX_READ_FAILURE_RATIO,
);

const YARD_INDEX_BY_CODE = new Map<string, number>(
  HOLLANDERSTORES_YARDS.map((yard, index) => [yard.code, index]),
);
const OPENING_READ_FAILURE_MARKER = " opening read failed: ";
const CLOSING_READ_FAILURE_MARKER = " closing read failed: ";

function isReadFailureEntry(entry: HollanderstoresPreservedYard): boolean {
  return (
    entry.reason.includes(OPENING_READ_FAILURE_MARKER) ||
    entry.reason.includes(CLOSING_READ_FAILURE_MARKER)
  );
}

function isChunkDeferralError(error: HollanderstoresRequestError): boolean {
  if (!ProviderChunkClock.isDeferral(error)) return false;
  // HTTP 503 ("origin-unavailable") on one yard's subdomain is isolated per
  // yard so a single down storefront never stalls 71 healthy siblings; chunk
  // allowance deferrals and HTTP 429 rate limits still defer the chunk.
  if (
    error instanceof ProviderRefusedDeferred &&
    error.failure.fault.kind === "origin-unavailable"
  ) {
    return false;
  }
  return true;
}

function hollanderstoresReadFailureReason(
  yard: HollanderstoresYard,
  phase: "opening" | "closing",
  error: unknown,
): string {
  const detail = error instanceof Error ? error.message : String(error);
  return hollanderstoresPreservedReason(
    `${yard.code} ${phase} read failed: ${detail}. This yard publishes nothing this run and keeps its previously published inventory; the other yards still publish.`,
  );
}

function addPreservedYard(
  existing: readonly HollanderstoresPreservedYard[] | undefined,
  entry: HollanderstoresPreservedYard,
): HollanderstoresPreservedYard[] {
  const byCode = new Map<string, HollanderstoresPreservedYard>(
    (existing ?? []).map((item) => [item.code, item]),
  );
  byCode.set(entry.code, entry);
  return [...byCode.values()].sort(
    (left, right) =>
      (YARD_INDEX_BY_CODE.get(left.code) ?? Number.MAX_SAFE_INTEGER) -
      (YARD_INDEX_BY_CODE.get(right.code) ?? Number.MAX_SAFE_INTEGER),
  );
}

function nextOpenedYardIndex(
  fromIndex: number,
  pages: readonly { readonly yard: string }[],
): number {
  const openedCodes = new Set(pages.map((page) => page.yard));
  let index = fromIndex;
  while (index < HOLLANDERSTORES_YARDS.length) {
    const candidate = HOLLANDERSTORES_YARDS[index];
    if (candidate && openedCodes.has(candidate.code)) return index;
    index++;
  }
  return HOLLANDERSTORES_YARDS.length;
}

function preserveFailedYard(
  currentState: HollanderstoresState,
  yard: HollanderstoresYard,
  index: number,
  phase: "opening" | "closing",
  error: unknown,
): HollanderstoresState | { phase: "failed"; errors: string[] } {
  const preserved = addPreservedYard(currentState.preserved, {
    code: yard.code,
    reason: hollanderstoresReadFailureReason(yard, phase, error),
  });
  const readFailures = preserved.filter(isReadFailureEntry);
  if (
    phase === "opening" &&
    currentState.pages.length === 0 &&
    preserved.length >= HOLLANDERSTORES_OPENING_CIRCUIT_BREAKER
  ) {
    return {
      phase: "failed",
      errors: [
        `Hollander Stores opening circuit breaker tripped: first ${preserved.length} yards failed to open with 0 healthy yards, so nothing publishes and all previously published inventory is preserved; a fresh crawl later today retries. First reasons follow.`,
        ...preserved.slice(0, 3).map((item) => item.reason),
      ],
    };
  }
  if (readFailures.length > HOLLANDERSTORES_MAX_READ_FAILURES) {
    return {
      phase: "failed",
      errors: [
        `Hollander Stores read failures exceeded systemic outage threshold (${readFailures.length} of ${HOLLANDERSTORES_YARDS.length} yards failed to read), so nothing publishes and all previously published inventory is preserved; a fresh crawl later today retries. First reasons follow.`,
        ...readFailures.slice(0, 3).map((item) => item.reason),
      ],
    };
  }
  const completed = {
    source: currentState.source,
    version: currentState.version,
    scope: currentState.scope,
    startedAt: currentState.startedAt || Date.now(),
    previousAcceptedCount: currentState.previousAcceptedCount,
    pages: currentState.pages,
    pending: null,
    decoded: currentState.decoded,
    requests: currentState.requests + 1,
    preserved,
  };
  if (phase === "opening") {
    const openedCount = currentState.pages.length + preserved.length;
    if (openedCount < HOLLANDERSTORES_YARDS.length) {
      return { ...completed, phase: "opening" };
    }
    if (currentState.pages.length === 0) {
      return {
        phase: "failed",
        errors: [
          `Hollander Stores opening failed in all ${preserved.length} yards, so nothing publishes and all previously published inventory is preserved; a fresh crawl later today retries. First reasons follow.`,
          ...preserved.slice(0, 3).map((item) => item.reason),
        ],
      };
    }
    return hollanderstoresMissing({ pages: currentState.pages }).length
      ? { ...completed, phase: "decoding" }
      : {
          ...completed,
          phase: "closing",
          closed: nextOpenedYardIndex(0, currentState.pages),
        };
  }
  const closed = nextOpenedYardIndex(index + 1, currentState.pages);
  if (closed !== HOLLANDERSTORES_YARDS.length) {
    return { ...completed, phase: "closing", closed };
  }
  if (preserved.length === HOLLANDERSTORES_YARDS.length) {
    return {
      phase: "failed",
      errors: [
        `Hollander Stores failed or drifted in all ${preserved.length} yards, so nothing publishes and all previously published inventory is preserved; a fresh crawl later today retries. First reasons follow.`,
        ...preserved.slice(0, 3).map((item) => item.reason),
      ],
    };
  }
  return { ...completed, phase: "ready", closed };
}

function advanceHollanderstoresPayload(
  currentState: HollanderstoresState,
  yard: HollanderstoresYard,
  index: number,
  pageNumber: number,
  phase: "opening" | "closing",
  payload:
    | { readonly kind: "raw"; readonly html: string }
    | { readonly kind: "slice"; readonly slice: HollanderstoresRosterSlice },
):
  | HollanderstoresState
  | { phase: "failed"; errors: string[] }
  | { phase: "missing-opening" } {
  const common = {
    source: currentState.source,
    version: currentState.version,
    scope: currentState.scope,
    startedAt: currentState.startedAt || Date.now(),
    previousAcceptedCount: currentState.previousAcceptedCount,
    pages: currentState.pages,
    pending: currentState.pending,
    decoded: currentState.decoded,
    requests: currentState.requests + 1,
    ...(currentState.preserved ? { preserved: currentState.preserved } : {}),
  };
  let parsed:
    | {
        readonly kind: "pending";
        readonly combined: NonNullable<HollanderstoresState["pending"]>;
      }
    | {
        readonly kind: "page";
        readonly page: HollanderstoresState["pages"][number];
      }
    | { readonly kind: "error"; readonly cause: unknown };
  try {
    const slice =
      payload.kind === "slice"
        ? payload.slice
        : parseHollanderstoresRoster(payload.html, yard, pageNumber);
    if (currentState.pending && currentState.pending.total !== slice.total)
      throw new Error(
        "Hollander Stores published total changed between list pages",
      );
    const combined = {
      yard: yard.code,
      total: slice.total,
      rows: [...(currentState.pending?.rows ?? []), ...slice.rows],
    };
    if (
      new Set(combined.rows.map((row) => row.url)).size !== combined.rows.length
    )
      throw new Error(
        "Hollander Stores repeated a destination between list pages",
      );
    parsed =
      slice.nextPage !== null
        ? { kind: "pending", combined }
        : {
            kind: "page",
            page: HollanderstoresPageSchema.parse(combined),
          };
  } catch (cause) {
    parsed = { kind: "error", cause };
  }
  if (parsed.kind === "error") {
    return preserveFailedYard(currentState, yard, index, phase, parsed.cause);
  }
  if (parsed.kind === "pending") {
    return currentState.phase === "opening"
      ? { ...common, phase: "opening", pending: parsed.combined }
      : currentState.phase === "closing"
        ? {
            ...common,
            phase: "closing",
            closed: currentState.closed,
            pending: parsed.combined,
          }
        : { ...common, phase: "opening", pending: parsed.combined };
  }
  const page = parsed.page;
  const completed = { ...common, pending: null };
  if (currentState.phase === "opening") {
    const pages = [...currentState.pages, page];
    const nextOpenedCount =
      pages.length + (currentState.preserved?.length ?? 0);
    if (nextOpenedCount < HOLLANDERSTORES_YARDS.length) {
      return { ...completed, pages, phase: "opening" };
    }
    return hollanderstoresMissing({ pages }).length
      ? { ...completed, pages, phase: "decoding" }
      : {
          ...completed,
          pages,
          phase: "closing",
          closed: nextOpenedYardIndex(0, pages),
        };
  }
  const opening = currentState.pages.find((entry) => entry.yard === yard.code);
  if (!opening) return { phase: "missing-opening" };
  // A yard whose census drifted is preserved: it publishes nothing
  // this run and its previous inventory stays. The others publish.
  const error = hollanderstoresCensusError(opening, page);
  const preserved = error
    ? addPreservedYard(currentState.preserved, {
        code: yard.code,
        reason: hollanderstoresPreservedReason(error),
      })
    : (currentState.preserved ?? []);
  const closed = nextOpenedYardIndex(index + 1, currentState.pages);
  if (closed !== HOLLANDERSTORES_YARDS.length) {
    return preserved.length
      ? { ...completed, phase: "closing", closed, preserved }
      : { ...completed, phase: "closing", closed };
  }
  if (preserved.length === HOLLANDERSTORES_YARDS.length) {
    return {
      phase: "failed",
      errors: [
        `Hollander Stores closing census drifted in all ${preserved.length} yards, so nothing publishes and all previously published inventory is preserved; a fresh crawl later today retries. First reasons follow.`,
        ...preserved.slice(0, 3).map((item) => item.reason),
      ],
    };
  }
  return preserved.length
    ? { ...completed, phase: "ready", closed, preserved }
    : { ...completed, phase: "ready", closed };
}

const decodedMakes = z.record(
  z.string().regex(/^[A-HJ-NPR-Z0-9]{17}$/),
  z.string().trim().min(1).max(100).nullable(),
);

export interface HollanderstoresOptions<E, R> {
  startCursor?: unknown;
  maxPages?: number;
  previousAcceptedCount?: number | null;
  readPage?: (
    yard: HollanderstoresYard,
    pageNumber: number,
    phase: "opening" | "closing",
  ) => Effect.Effect<string, HollanderstoresRequestError>;
  decodeBatch: (
    vins: readonly string[],
  ) => Effect.Effect<
    Record<string, string | null>,
    HollanderstoresRequestError
  >;
  onKnownMakes?: (makes: Readonly<Record<string, string>>) => void;
  loadKnownMakes?: (
    vins: readonly string[],
  ) => Effect.Effect<Record<string, string>, HollanderstoresProviderError>;
  onBatch: (vehicles: HollanderstoresVehicle[]) => Effect.Effect<void, E, R>;
  onYards?: (yards: HollanderstoresYard[]) => Effect.Effect<void, E, R>;
}
export interface HollanderstoresStreamResult {
  source: "hollanderstores";
  status: "paused" | "complete" | "failed";
  cursor: HollanderstoresCursor;
  count: number;
  pagesProcessed: number;
  accounting: ConnectorChunkAccounting;
  observedVins: string[];
  errors: string[];
  warnings: string[];
}
export function streamHollanderstoresInventory<E, R>(
  options: HollanderstoresOptions<E, R>,
) {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? 1;
    const start = yield* hollanderstoresAttempt("resume checkpoint", () => {
      if (!Number.isSafeInteger(budget) || budget < 1 || budget > 8)
        throw new Error("Use a chunk request budget from 1 through 8");
      const value = HollanderstoresCursor.parse(
        options.startCursor ??
          HollanderstoresCursor.initial(options.previousAcceptedCount ?? null),
      );
      if (
        options.previousAcceptedCount !== undefined &&
        value.previousAcceptedCount !== options.previousAcceptedCount
      )
        throw new Error("Previous accepted count contradicts checkpoint");
      return value;
    });
    const empty: HollanderstoresStreamResult = {
      source: "hollanderstores",
      status: "paused",
      cursor: start,
      count: 0,
      pagesProcessed: 0,
      accounting: {
        recordsProcessed: 0,
        recordsRejected: 0,
        recordsExcluded: 0,
        duplicateVehicles: 0,
      },
      observedVins: [],
      errors: [],
      warnings: [],
    };
    if (start.phase === "complete")
      return { ...empty, status: "complete" as const };
    // Only chunk boundaries are persisted. Keep typed, individually validated
    // HTTP/decode results in memory instead of cloning and hashing the entire
    // census after each of the chunk's (at most eight) requests.
    let cursor: HollanderstoresState = start;
    let missingVins: string[] | undefined;
    let pagesProcessed = 0;
    while (cursor.phase !== "ready" && pagesProcessed < budget) {
      const current: HollanderstoresState = cursor;
      yield* hollanderstoresAttempt("run lifetime", () => {
        if (
          current.startedAt &&
          (Date.now() < current.startedAt ||
            Date.now() - current.startedAt > HOLLANDERSTORES_CENSUS_LIFETIME_MS)
        )
          throw new Error(
            "Eight-hour census lifetime expired; restart after inspecting freshness",
          );
      });
      if (current.phase === "decoding") {
        const missing = (missingVins ??= hollanderstoresMissing(current));
        const decodedSoFar = Object.keys(current.decoded).length;
        const remainingBatches = Math.ceil(
          (missing.length - decodedSoFar) / 50,
        );
        const batchCount = Math.min(
          HOLLANDERSTORES_CHUNK_CONCURRENCY,
          remainingBatches,
          budget - pagesProcessed,
        );
        const slices: string[][] = [];
        for (let b = 0; b < batchCount; b++) {
          const offset = decodedSoFar + b * 50;
          const slice = missing.slice(offset, offset + 50);
          if (slice.length > 0) slices.push(slice);
        }
        const fetchedBatches = yield* Effect.forEach(
          slices,
          (needed) =>
            Effect.either(options.decodeBatch(needed)).pipe(
              Effect.map((result) => ({ needed, result })),
            ),
          { concurrency: HOLLANDERSTORES_CHUNK_CONCURRENCY },
        );
        let pausedOnDeferral = false;
        let state: HollanderstoresState = current;
        for (const item of fetchedBatches) {
          if (Either.isLeft(item.result)) {
            const deferred = yield* Effect.fail(item.result.left).pipe(
              ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
            );
            if (Option.isNone(deferred)) {
              pausedOnDeferral = true;
              break;
            }
            return deferred.value;
          }
          const rawDecoded = item.result.right;
          const currentState: HollanderstoresState = state;
          const decoded = yield* hollanderstoresAttempt(
            "VIN batch values",
            () => decodedMakes.parse(rawDecoded),
          );
          const common = {
            source: currentState.source,
            version: currentState.version,
            scope: currentState.scope,
            startedAt: currentState.startedAt || Date.now(),
            previousAcceptedCount: currentState.previousAcceptedCount,
            pages: currentState.pages,
            pending: currentState.pending,
            decoded: currentState.decoded,
            requests: currentState.requests + 1,
            ...(currentState.preserved
              ? { preserved: currentState.preserved }
              : {}),
          };
          const next = yield* hollanderstoresAttempt(
            "VIN batch membership",
            (): HollanderstoresState => {
              if (
                Object.keys(decoded).length !== item.needed.length ||
                item.needed.some((vin) => !Object.hasOwn(decoded, vin))
              )
                throw new Error(
                  "VIN cache/decode returned missing or foreign identities",
                );
              const values: Record<string, string | null> = {
                ...currentState.decoded,
              };
              for (const vin of item.needed) {
                const make = decoded[vin];
                if (make === undefined)
                  throw new Error(
                    "VIN decode returned undefined make for " + vin,
                  );
                values[vin] = make;
              }
              return Object.keys(values).length === missing.length
                ? {
                    ...common,
                    decoded: values,
                    phase: "closing",
                    closed: nextOpenedYardIndex(0, currentState.pages),
                  }
                : { ...common, decoded: values, phase: "decoding" };
            },
          );
          yield* hollanderstoresAttempt("census bounds", () => {
            if (
              next.requests > HOLLANDERSTORES_MAX_REQUESTS ||
              next.pages.reduce(
                (sum, page) => sum + page.total,
                next.phase === "opening" ? (next.pending?.total ?? 0) : 0,
              ) > HOLLANDERSTORES_MAX_ROWS
            )
              throw new Error(
                "Hollander Stores census exceeds request or row bounds",
              );
          });
          state = next;
          pagesProcessed++;
        }
        cursor = state;
        if (pausedOnDeferral) break;
        if (start.phase === "decoding" && cursor.phase !== "decoding") break;
        continue;
      }

      const openedCount =
        current.pages.length + (current.preserved?.length ?? 0);
      const startIndex: number =
        current.phase === "opening" ? openedCount : current.closed;
      const firstYard: HollanderstoresYard | undefined =
        HOLLANDERSTORES_YARDS[startIndex];
      if (!firstYard)
        return yield* Effect.fail(
          new HollanderstoresProviderError({
            operation: "yard traversal",
            cause: "Missing ordered yard",
          }),
        );
      const canBatchNonPaged =
        current.pending === null && !hollanderstoresIsSoloYard(firstYard);
      const phase: "opening" | "closing" =
        current.phase === "opening" ? "opening" : "closing";
      const openedCodes =
        phase === "closing"
          ? new Set(current.pages.map((page) => page.yard))
          : null;
      const batchTargets: Array<{
        readonly yard: HollanderstoresYard;
        readonly index: number;
      }> = [];
      if (canBatchNonPaged) {
        const limit = Math.min(
          HOLLANDERSTORES_CHUNK_CONCURRENCY,
          budget - pagesProcessed,
        );
        for (
          let idx = startIndex;
          idx < HOLLANDERSTORES_YARDS.length && batchTargets.length < limit;
          idx++
        ) {
          const candidate = HOLLANDERSTORES_YARDS[idx];
          if (!candidate) break;
          if (openedCodes !== null && !openedCodes.has(candidate.code))
            continue;
          if (hollanderstoresIsSoloYard(candidate)) break;
          batchTargets.push({ yard: candidate, index: idx });
        }
      }
      const pageTargets: Array<{
        readonly yard: HollanderstoresYard;
        readonly index: number;
        readonly pageNumber: number;
      }> =
        batchTargets.length > 1
          ? batchTargets.map(({ yard, index }) => ({
              yard,
              index,
              pageNumber: 1,
            }))
          : [
              {
                yard: firstYard,
                index: startIndex,
                pageNumber: current.pending
                  ? current.pending.rows.length / 20 + 1
                  : 1,
              },
            ];
      const readTarget = (target: {
        readonly yard: HollanderstoresYard;
        readonly index: number;
        readonly pageNumber: number;
      }): Effect.Effect<
        | { readonly kind: "raw"; readonly html: string }
        | {
            readonly kind: "slice";
            readonly slice: HollanderstoresRosterSlice;
          },
        HollanderstoresRequestError
      > =>
        options.readPage
          ? options
              .readPage(target.yard, target.pageNumber, phase)
              .pipe(Effect.map((html) => ({ kind: "raw" as const, html })))
          : fetchAndParseHollanderstoresPage(
              target.yard,
              undefined,
              target.pageNumber,
            ).pipe(Effect.map((slice) => ({ kind: "slice" as const, slice })));
      const [singleTarget] = pageTargets;
      const fetchedPages: Array<
        | {
            readonly target: (typeof pageTargets)[number];
            readonly result: Either.Either<
              | { readonly kind: "raw"; readonly html: string }
              | {
                  readonly kind: "slice";
                  readonly slice: HollanderstoresRosterSlice;
                },
              HollanderstoresRequestError
            >;
          }
        | undefined
      > =
        pageTargets.length === 1 && singleTarget !== undefined
          ? [
              {
                target: singleTarget,
                result: yield* Effect.either(readTarget(singleTarget)),
              },
            ]
          : yield* Effect.forEach(
              pageTargets,
              (target) =>
                Effect.either(readTarget(target)).pipe(
                  Effect.map((result) => ({ target, result })),
                ),
              { concurrency: HOLLANDERSTORES_CHUNK_CONCURRENCY },
            );

      let state: HollanderstoresState = current;
      let pausedOnDeferral = false;
      for (let slot = 0; slot < fetchedPages.length; slot++) {
        const fetched = fetchedPages[slot];
        // Release raw HTML from the batch array as soon as it is consumed.
        fetchedPages[slot] = undefined;
        if (!fetched) continue;
        const currentState: HollanderstoresState = state;
        const { yard, index, pageNumber } = fetched.target;
        let next: HollanderstoresState | { phase: "failed"; errors: string[] };
        if (Either.isLeft(fetched.result)) {
          if (isChunkDeferralError(fetched.result.left)) {
            const deferred = yield* Effect.fail(fetched.result.left).pipe(
              ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
            );
            if (Option.isNone(deferred)) {
              pausedOnDeferral = true;
              break;
            }
            return deferred.value;
          }
          next = preserveFailedYard(
            currentState,
            yard,
            index,
            phase,
            fetched.result.left,
          );
        } else {
          const outcome = advanceHollanderstoresPayload(
            currentState,
            yard,
            index,
            pageNumber,
            phase,
            fetched.result.right,
          );
          if (outcome.phase === "missing-opening")
            return yield* Effect.fail(
              new HollanderstoresProviderError({
                operation: "complete native card view " + yard.code,
                cause: "Missing opening yard census",
              }),
            );
          next = outcome;
        }
        // A frozen opening cannot be repaired by re-POSTing the closing roster.
        // A failed result ends the durable source without workflow step retries.
        // Every yard failed/drifted or a systemic outage threshold tripped, so
        // a fresh crawl later in the day can pass.
        if (next.phase === "failed")
          return {
            ...empty,
            status: "failed" as const,
            failureKind: "transient" as const,
            cursor:
              pagesProcessed === 0
                ? start
                : yield* hollanderstoresAttempt("failed checkpoint", () =>
                    HollanderstoresCursor.checkpoint(state),
                  ),
            pagesProcessed: pagesProcessed + 1,
            errors: next.errors,
          };
        yield* hollanderstoresAttempt("census bounds", () => {
          if (
            next.requests > HOLLANDERSTORES_MAX_REQUESTS ||
            next.pages.reduce(
              (sum, page) => sum + page.total,
              next.phase === "opening" ? (next.pending?.total ?? 0) : 0,
            ) > HOLLANDERSTORES_MAX_ROWS
          )
            throw new Error(
              "Hollander Stores census exceeds request or row bounds",
            );
        });
        state = next;
        pagesProcessed++;
      }
      cursor = state;
      if (pausedOnDeferral) break;
    }
    if (cursor.phase !== "ready")
      return {
        ...empty,
        cursor: yield* hollanderstoresAttempt("checkpoint advance", () =>
          HollanderstoresCursor.checkpoint(cursor),
        ),
        pagesProcessed,
      };
    const ready = cursor;
    if (ready !== start)
      yield* hollanderstoresAttempt("ready checkpoint", () =>
        HollanderstoresCursor.checkpoint(ready),
      );
    yield* hollanderstoresAttempt("completed census lifetime", () => {
      if (
        Date.now() < ready.startedAt ||
        Date.now() - ready.startedAt > HOLLANDERSTORES_CENSUS_LIFETIME_MS
      )
        throw new Error(
          "Eight-hour census lifetime expired; preserve inventory and restart after inspecting freshness",
        );
    });
    const known = options.loadKnownMakes
      ? yield* options.loadKnownMakes(
          ready.pages.flatMap((page) =>
            page.rows.filter((row) => row.make).map((row) => row.vin),
          ),
        )
      : {};
    options.onKnownMakes?.(known);
    const drifted = ready.preserved ?? [];
    const snapshot = yield* hollanderstoresAttempt(
      "whole-source and per-yard quality",
      () => {
        const value = hollanderstoresSnapshot(
          ready.pages,
          { ...hollanderstoresSeed, ...known, ...ready.decoded },
          ready.previousAcceptedCount,
          new Set(drifted.map((yard) => yard.code)),
        );
        if (value.errors.length) throw new Error(value.errors.join("; "));
        return value;
      },
    );
    // Drifted and quality-rejected yards, in yard order, so the checkpoint
    // lists each preserved yard once.
    const rejected = new Map(
      [...drifted, ...snapshot.rejectedYards].map((yard) => [yard.code, yard]),
    );
    const preserved = HOLLANDERSTORES_YARDS.flatMap((yard) => {
      const value = rejected.get(yard.code);
      return value ? [value] : [];
    });
    // A census in which no yard publishes is a source failure, never an
    // accepted empty run.
    yield* hollanderstoresAttempt("publishing yards", () => {
      if (preserved.length === HOLLANDERSTORES_YARDS.length)
        throw new Error(
          `every yard failed its census or quality guard, so nothing publishes and all previously published inventory is preserved. Inspect the parser and the first reasons before the next crawl: ${preserved
            .slice(0, 3)
            .map((yard) => yard.reason)
            .join(" | ")}`,
        );
    });
    if (options.onYards) {
      const preservedCodes = new Set(preserved.map((yard) => yard.code));
      yield* options.onYards(
        HOLLANDERSTORES_YARDS.filter((yard) => !preservedCodes.has(yard.code)),
      );
    }
    yield* options.onBatch(snapshot.vehicles);
    const complete = yield* hollanderstoresAttempt(
      "terminal checkpoint",
      () => {
        return HollanderstoresCursor.checkpoint({
          source: ready.source,
          version: ready.version,
          scope: ready.scope,
          startedAt: ready.startedAt,
          previousAcceptedCount: ready.previousAcceptedCount,
          pages: ready.pages,
          pending: null,
          decoded: ready.decoded,
          requests: ready.requests,
          phase: "complete",
          closed: ready.closed,
          ...(preserved.length > 0 ? { preserved } : {}),
        });
      },
    );
    return {
      ...empty,
      status: "complete" as const,
      cursor: complete,
      pagesProcessed,
      count: snapshot.vehicles.length,
      accounting: snapshot.accounting,
      observedVins: snapshot.observedVins,
      warnings: snapshot.warnings,
    };
  }).pipe(
    ProviderChunkClock.deadline({
      duration: HOLLANDERSTORES_CHUNK_WALL_LIMIT,
      onTimeout: () =>
        new HollanderstoresProviderError({
          operation: "chunk deadline",
          cause: `The ${Duration.format(HOLLANDERSTORES_CHUNK_WALL_LIMIT)} step allowance expired; retry from the previous checkpoint`,
        }),
    }),
  );
}
