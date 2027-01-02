import {
  urgiisBrokenModelRoute,
  urgiisModelCoverage,
  urgiisUnreadableModelCoverage,
} from "./urgiis-model-coverage";
import { URGIIS_EMPTY_MODEL_MINIMUM } from "./urgiis-schema";
import { ingestionValidation } from "./ingestion-validation";
import { urgiisArrivalsCoverage } from "./urgiis-arrivals";
import {
  resumeUrgiisCensus,
  type UrgiisCensusHistory,
} from "./urgiis-census-session";
import {
  UrgiisCensus,
  urgiisCarry,
  urgiisDefer,
  urgiisRevalidated,
  urgiisRevalidationCars,
  urgiisModelFailureStreak,
  URGIIS_MODEL_FAILURE_STREAK,
  URGIIS_SWEEP_MS,
  URGIIS_RUN_DAYS,
  urgiisCarryMs,
  URGIIS_DAY_MS,
} from "./urgiis-census";
import { UrgiisTenant } from "./urgiis-tenant";
import { urgiisDetailPresence, urgiisDetailSeller } from "./urgiis-detail";
import { Duration, Effect, Either, Option } from "effect";
import type { Yard } from "~/lib/yard";
import type { CanonicalVehicle } from "./types";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import {
  UrgiisCursor,
  URGIIS_MAX_REQUESTS,
  URGIIS_PAGE_ATTEMPTS,
} from "./urgiis-cursor";
import { URGIIS_MAX_CHUNK_PAGES } from "./urgiis-run-cursor";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import {
  urgiisTasks,
  urgiisFingerprint,
  type UrgiisEntry,
  type UrgiisTask,
} from "./urgiis-traversal";
import {
  iisCards,
  iisDeclaresSupplier,
  iisDirectory,
  iisDocument,
  iisValidateModelPage,
} from "./urgiis-catalog";
import { iisText } from "./iis-html";
import {
  urgiisSnapshot,
  validateUrgiisSnapshot,
  type UrgiisModelPage,
} from "./urgiis-snapshot";
import {
  isBoatInitialPageFailure,
  readUrgiisPage,
  urgiisError,
  urgiisInitialOpeningRead,
  type UrgiisError,
} from "./urgiis-client";
import {
  URGIIS_MAX_CLOSING_REPAIRS,
  type UrgiisDirectoryEntry,
  applyUrgiisClosingRepair,
  findClosingCapBreach,
  reuseUrgiisRepairDetail,
  urgiisClosingEvidence,
  urgiisClosingRepairMenus,
  urgiisClosingVanishedModels,
  urgiisMenuControlsChanged,
} from "./urgiis-closing";
import {
  PROVIDER_CHUNK_WALL_LIMIT,
  ProviderChunkClock,
  type ProviderChunkDeferral,
} from "./provider-chunk-clock";

export interface UrgiisOptions<E, R> extends UrgiisCensusHistory {
  startCursor?: unknown;
  now?: number;
  maxPages?: number;
  tenants?: readonly UrgiisTenant[];
  /** Takes its own shared host turn; fails with a deferral, never wrapped,
   * when the turn cannot arrive and finish within the chunk or a browser
   * tenant's session cannot open for capacity (a busy plan or spent cap). */
  readPage: (
    url: string,
    tenant: UrgiisTenant,
  ) => Effect.Effect<string, UrgiisError | ProviderChunkDeferral>;
  onBatch: (vehicles: CanonicalVehicle[]) => Effect.Effect<void, E, R>;
  onYards?: (yards: Yard[]) => Effect.Effect<void, E, R>;
  /** `readPage` ends every page within the chunk itself, so a tenant with
   * slow pages needs no chunk of its own for each model. */
  boundedPages?: boolean;
}
export interface UrgiisStreamResult<Cursor = UrgiisCursor> {
  source: "urgiis";
  status: "paused" | "complete" | "failed";
  cursor: Cursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
  checkpointState?: UrgiisCensus;
  seed?: { path: string; stateHash: string } | null;
}
export const UrgiisStreamResult = {
  empty: <Cursor>(
    cursor: Cursor,
    status: UrgiisStreamResult["status"],
  ): UrgiisStreamResult<Cursor> => ({
    source: "urgiis",
    status,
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
  }),
} as const;
export const URGIIS_BOAT_CIRCUIT_BREAKER_THRESHOLD = 2;
export const URGIIS_BOAT_BROWSER_ATTEMPTS = 2;
export const URGIIS_BOAT_INITIAL_PAGE_BLOCK_PREFIX =
  "Boat initial page blocked/timed out:";
export const URGIIS_BOAT_CIRCUIT_BREAKER_PREFIX =
  "Boat circuit breaker tripped:";

export function isBoatInitialPageBlockedEntry(
  entry: UrgiisCursor["completed"][number],
): boolean {
  return (
    "blocked" in entry &&
    entry.blocked.startsWith(URGIIS_BOAT_INITIAL_PAGE_BLOCK_PREFIX)
  );
}

export function isBoatCircuitBreakerEntry(
  entry: UrgiisCursor["completed"][number],
): boolean {
  return (
    "blocked" in entry &&
    entry.blocked.startsWith(URGIIS_BOAT_CIRCUIT_BREAKER_PREFIX)
  );
}

/** True when at least one Boat tenant in this run has already passed its
 * opening read (accepted, or active past its opening read with
 * `phase !== "opening"` or `entries.length > 0`). Once Boat/Camoucat is proven
 * working for the run, individual blocked Boat yards are isolated and must not
 * trip the circuit breaker. A Boat yard blocked without accepting (for example
 * after 3 wake failures) does not prove Boat opened. */
export function hasAnyBoatYardOpened(
  completed: readonly UrgiisCursor["completed"][number][],
  active: readonly {
    readonly code: string;
    readonly cursor: UrgiisCursor;
  }[],
  tenants: readonly UrgiisTenant[],
): boolean {
  const boatCodes = new Set(
    tenants.filter((t) => t.transport === "boat").map((t) => t.code),
  );
  if (boatCodes.size === 0) return false;
  for (const done of completed) {
    if (!boatCodes.has(done.code)) continue;
    if ("accepted" in done) {
      return true;
    }
  }
  for (const item of active) {
    if (!boatCodes.has(item.code)) continue;
    if (
      item.cursor.phase !== "complete" &&
      (item.cursor.phase !== "opening" || item.cursor.entries.length > 0)
    ) {
      return true;
    }
  }
  return false;
}

/** Trailing consecutive Boat tenants in `tenants` order that failed on their
 * opening initial page with a block or `/read` timeout. A Boat tenant that
 * passed its opening initial page resets the streak; non-Boat tenants and
 * blocked-without-opening Boat entries leave it unchanged. */
export function consecutiveBoatInitialFailures(
  completed: readonly UrgiisCursor["completed"][number][],
  active: readonly {
    readonly code: string;
    readonly cursor: UrgiisCursor;
  }[],
  tenants: readonly UrgiisTenant[],
): string[] {
  const completedByCode = new Map(completed.map((c) => [c.code, c]));
  const activeByCode = new Map(active.map((a) => [a.code, a.cursor]));
  let streak: string[] = [];
  for (const tenant of tenants) {
    if (tenant.transport !== "boat") continue;
    const done = completedByCode.get(tenant.code);
    if (done) {
      if (isBoatInitialPageBlockedEntry(done)) {
        streak = [...streak, tenant.code];
      } else if ("accepted" in done) {
        streak = [];
      }
      continue;
    }
    const own = activeByCode.get(tenant.code);
    if (
      own &&
      own.phase !== "complete" &&
      (own.phase !== "opening" || own.entries.length > 0)
    ) {
      streak = [];
    }
  }
  return streak;
}

export function boatCircuitBreakerTrip(
  completed: readonly UrgiisCursor["completed"][number][],
  active: readonly {
    readonly code: string;
    readonly cursor: UrgiisCursor;
  }[],
  tenants: readonly UrgiisTenant[],
): string[] | null {
  if (hasAnyBoatYardOpened(completed, active, tenants)) return null;
  const streak = consecutiveBoatInitialFailures(completed, active, tenants);
  return streak.length >= URGIIS_BOAT_CIRCUIT_BREAKER_THRESHOLD ? streak : null;
}

export function boatCircuitBreakerReason(
  failedCodes: readonly string[],
): string {
  return `${URGIIS_BOAT_CIRCUIT_BREAKER_PREFIX} ${failedCodes.length} consecutive Boat tenants (${failedCodes.join(", ")}) failed on their initial page (blocked or timed out); preserving prior inventory without further Boat requests.`;
}

export const urgiisChunkTimeout = () =>
  urgiisError(
    "chunk deadline",
    `${Duration.format(PROVIDER_CHUNK_WALL_LIMIT)} request/body limit exceeded`,
  );
function parseEntry(
  raw: string,
  task: UrgiisTask,
  tenant: UrgiisTenant,
  now: number,
): UrgiisEntry {
  const receipt = { url: task.url, bytes: Buffer.byteLength(raw) };
  if (task.kind === "owner") {
    const text = iisText(iisDocument(raw, tenant)).replace(/’/g, "'");
    if (!tenant.ownerClaims.every((claim) => text.includes(claim)))
      throw new Error(
        "Official yard ownership/address changed for " + tenant.code,
      );
    return {
      ...receipt,
      kind: "owner",
      identity: urgiisFingerprint(tenant.ownerClaims),
    };
  }
  if (task.kind === "makes" || task.kind === "menu")
    return {
      ...receipt,
      kind: task.kind,
      controls: iisDirectory(
        raw,
        tenant,
        task.kind === "menu" ? task.make : undefined,
      ),
    };
  if (task.kind === "detail")
    return {
      ...receipt,
      kind: "detail",
      seller: urgiisDetailSeller(raw, tenant, task),
      readAt: now,
    };
  const page = iisCards(
    raw,
    tenant,
    task.kind === "arrivals" ? "arrivals" : "model",
  );
  if (task.kind === "model") iisValidateModelPage(page, task.model, true);
  else if (page.capped)
    throw new Error(
      "IIS native 500-card arrivals boundary reached at " + task.url,
    );
  return task.kind === "model"
    ? {
        ...receipt,
        kind: "model",
        records: page.records,
        freshness: {
          kind:
            page.nativeEmpty &&
            task.model.count >= URGIIS_EMPTY_MODEL_MINIMUM &&
            !urgiisBrokenModelRoute(task.model)
              ? "retry"
              : "read",
          readAt: now,
        },
      }
    : { ...receipt, kind: "arrivals", records: page.records };
}
export const boundary = <T>(operation: string, run: () => T) =>
  ingestionValidation({
    try: run,
    catch: (cause) => urgiisError(operation, cause),
  });
/** The inventory one tenant's complete evidence holds. */
export function urgiisTenantSnapshot(
  tenant: UrgiisTenant,
  entries: readonly UrgiisEntry[],
) {
  const tasks = urgiisTasks(entries, tenant);
  const pages: UrgiisModelPage[] = [];
  entries.forEach((entry, i) => {
    const task = tasks[i];
    if (entry.kind === "model" && task?.kind === "model")
      pages.push({
        make: task.make,
        model: task.model,
        records: entry.records,
      });
  });
  const sellers = new Map(
    entries.flatMap((entry) =>
      entry.kind === "detail" ? [[entry.url, entry.seller] as const] : [],
    ),
  );
  const arrivals = entries.find((e) => e.kind === "arrivals");
  return urgiisSnapshot(
    pages,
    tenant,
    sellers,
    arrivals && "records" in arrivals ? arrivals.records : [],
  );
}
/** One chunk of a serial crawl over `options.tenants`, as the qualification
 * replays run it. Production runs use `streamUrgiisRun`. */
export function streamUrgiisInventory<E, R>(options: UrgiisOptions<E, R>) {
  return Effect.gen(function* () {
    const tenants = options.tenants ?? URGIIS_TENANTS;
    const budget = options.maxPages ?? 3;
    if (
      !Number.isSafeInteger(budget) ||
      budget < 1 ||
      budget > URGIIS_MAX_CHUNK_PAGES
    )
      return yield* Effect.fail(
        urgiisError(
          "chunk budget",
          `Use 1 to ${URGIIS_MAX_CHUNK_PAGES} native pages per chunk`,
        ),
      );
    let cursor = yield* boundary("checkpoint", () =>
      UrgiisCursor.parse(
        options.startCursor ?? UrgiisCursor.initial(tenants),
        tenants,
      ),
    );
    if (cursor.phase === "complete")
      return UrgiisStreamResult.empty(cursor, "complete");
    const resumed = yield* resumeUrgiisCensus(
      cursor,
      tenants,
      options.now ?? Date.now(),
      options,
    );
    const { begun } = resumed;
    if (begun)
      cursor = yield* boundary("begin census", () =>
        UrgiisCursor.checkpoint({ ...cursor, ...begun }, tenants),
      );
    const result = yield* crawlUrgiisTenants(options, cursor, resumed.census);
    return {
      ...result,
      warnings: [...resumed.warnings, ...result.warnings],
      ...(begun ? { seed: resumed.seed } : {}),
      ...(resumed.changed && !result.checkpointState
        ? { checkpointState: resumed.census }
        : {}),
    };
  }).pipe(
    ProviderChunkClock.deadline({
      duration: PROVIDER_CHUNK_WALL_LIMIT,
      onTimeout: urgiisChunkTimeout,
    }),
  );
}
/** Crawls `options.tenants` in order from a started cursor, for one chunk,
 * inside the caller's chunk deadline. A run crawls several tenants at once by
 * giving each its own cursor over that tenant alone (`streamUrgiisRun`). */
export function crawlUrgiisTenants<E, R>(
  options: UrgiisOptions<E, R>,
  start: UrgiisCursor,
  accepted: UrgiisCensus,
) {
  return Effect.gen(function* () {
    const tenants = options.tenants ?? URGIIS_TENANTS;
    const budget = options.maxPages ?? 3;
    let cursor = start;
    let census = accepted;
    const result = UrgiisStreamResult.empty(cursor, "paused");
    const resumedCursor = cursor;
    const wallNow = options.now ?? Date.now();
    // Date every observation conservatively at the persistent run start. Carry,
    // retry and acceptance decisions use this same clock across chunk retries.
    const now = cursor.startedAt ?? wallNow;
    const startedAt = now;
    if (cursor.retryAt !== undefined && wallNow < cursor.retryAt)
      return {
        ...result,
        cursor,
        warnings: [
          ...result.warnings,
          `URG IIS provider cooldown lasts until ${new Date(cursor.retryAt).toISOString()}; no requests made.`,
        ],
      };
    // Older checkpoints without a kind keep their one-day deadline.
    const runKind = cursor.runKind ?? "incremental";
    const runDays = URGIIS_RUN_DAYS[runKind];
    const carry = urgiisCarryMs(runKind);
    if (wallNow - startedAt >= runDays * URGIIS_DAY_MS - 8 * 60_000)
      return {
        ...result,
        cursor,
        status: "failed" as const,
        errors: [
          `URG IIS census has less than one chunk left before its ${runDays === 1 ? "one-day" : `three-day ${runKind} census`} deadline; restart with fresh evidence. Prior inventory is preserved.`,
        ],
      };
    let unsealed = false;
    while (cursor.phase !== "complete") {
      const tenant = tenants[cursor.completed.length];
      if (!tenant)
        return yield* Effect.fail(
          urgiisError("next tenant", "Qualified tenant is missing"),
        );
      // Collect every pending retry model URL collected during this run along
      // with its ISO readAt timestamp and menu badge count for block diagnostics.
      type BlockedRetryModel = {
        readonly url: string;
        readonly readAt: string;
        readonly badge: number;
      };
      const collectRetryModels = (
        extra?: BlockedRetryModel,
      ): BlockedRetryModel[] => {
        const byUrl = new Map<string, BlockedRetryModel>();
        const currentEntries =
          cursor.phase === "complete" ? [] : cursor.entries;
        const currentTasks = urgiisTasks(currentEntries, tenant);
        currentEntries.forEach((entry, i) => {
          if (entry.kind !== "model" || entry.freshness.kind !== "retry")
            return;
          const matching = currentTasks[i];
          const badge = matching?.kind === "model" ? matching.model.count : 0;
          byUrl.set(entry.url, {
            url: entry.url,
            readAt: new Date(entry.freshness.readAt).toISOString(),
            badge,
          });
        });
        if (extra) byUrl.set(extra.url, extra);
        return [...byUrl.values()];
      };
      // A tenant's failure ends only that tenant: it emits nothing and its
      // previous inventory stays published, outside this run's floors and
      // baselines. `bytes` is the failed request's body, or null for none.
      const blockTenant = (
        reason: string,
        bytes: number | null,
        options: {
          readonly extraRetry?: BlockedRetryModel;
        } = {},
      ) =>
        Effect.gen(function* () {
          const retryModels = collectRetryModels(options.extraRetry);
          const fullReason = retryModels.length
            ? `${reason} Retry models (${retryModels.length}): ${retryModels
                .map((r) => `${r.url} (badge=${r.badge}, readAt=${r.readAt})`)
                .join("; ")}.`
            : reason;
          const next = yield* boundary("blocked tenant checkpoint", () =>
            UrgiisCursor.nextTenant(
              bytes === null
                ? cursor
                : {
                    ...cursor,
                    requests: cursor.requests + 1,
                    bytes: cursor.bytes + bytes,
                  },
              { code: tenant.code, blocked: fullReason },
              tenants,
              urgiisFingerprint(census),
            ),
          );
          cursor = next;
          unsealed = false;
          result.checkpointState = census;
          if (bytes !== null) result.pagesProcessed++;
          result.warnings.push(`${tenant.code}: ${fullReason}`);
        });
      if (tenant.transport === "boat" && cursor.entries.length === 0) {
        const trippedBy = boatCircuitBreakerTrip(cursor.completed, [], tenants);
        if (trippedBy !== null) {
          yield* blockTenant(boatCircuitBreakerReason(trippedBy), null);
          continue;
        }
      }
      // Read the same page again in the next chunk, before giving up on it.
      // Nothing from the failed read is kept.
      const readAgain = (
        url: string,
        attempt: number,
        failure: string,
        bytes: number,
        maxAttempts = URGIIS_PAGE_ATTEMPTS,
      ) =>
        boundary("failed read checkpoint", () =>
          UrgiisCursor.checkpoint(
            {
              ...cursor,
              requests: cursor.requests + 1,
              bytes: cursor.bytes + bytes,
              failedReads: { url, attempts: attempt },
            },
            tenants,
          ),
        ).pipe(
          Effect.map((next) => {
            cursor = next;
            unsealed = false;
            result.pagesProcessed++;
            result.warnings.push(
              `${tenant.code}: ${failure} Reading ${url} again in the next chunk (attempt ${attempt + 1} of ${maxAttempts}).`,
            );
          }),
        );
      // A Retry-After pauses this frontier: the checkpointed result to return,
      // or undefined when the refusal gave none.
      const pauseFor = (error: UrgiisError) =>
        Effect.gen(function* () {
          if (error.kind !== "blocked" || error.retryAfterMs <= 0)
            return undefined;
          const retryAt = (options.now ?? Date.now()) + error.retryAfterMs;
          if (!Number.isSafeInteger(retryAt)) return undefined;
          cursor = yield* boundary("provider cooldown checkpoint", () =>
            UrgiisCursor.checkpoint(
              { ...cursor, retryAt, requests: cursor.requests + 1 },
              tenants,
            ),
          );
          return {
            ...result,
            cursor,
            pagesProcessed: result.pagesProcessed + 1,
            warnings: [...result.warnings, error.message],
          };
        });
      const phaseOf = (entries: readonly UrgiisEntry[]) =>
        entries.length === urgiisTasks(entries, tenant).length &&
        !entries.some(
          (e) =>
            e.kind === "model" &&
            (e.freshness.kind === "retry" || e.freshness.kind === "repair"),
        )
          ? ("closing" as const)
          : ("opening" as const);
      const tasks = urgiisTasks(cursor.entries, tenant);
      const previousTenant =
        cursor.runKind === "cold"
          ? undefined
          : census.tenants.find((t) => t.code === tenant.code);
      if (
        cursor.phase === "opening" &&
        cursor.entries.length === tasks.findIndex((t) => t.kind === "model")
      ) {
        const coverage = urgiisArrivalsCoverage(cursor.entries, previousTenant);
        if (coverage.kind === "overflow")
          result.warnings.push(
            `${tenant.code}: arrivals window may have overflowed (${coverage.reason}); requiring a full census today. Failed model requests cannot carry old donors in this census.`,
          );
      }
      if (unsealed && cursor.phase !== "opening") {
        const sealed = yield* boundary("carried frontier checkpoint", () =>
          UrgiisCursor.checkpoint(cursor, tenants),
        );
        cursor = { ...cursor, checksum: sealed.checksum };
        unsealed = false;
      }
      if (cursor.phase === "ready") {
        const openingCoverage = urgiisModelCoverage(cursor.entries);
        const coverage = openingCoverage.blocked
          ? openingCoverage
          : urgiisModelCoverage(cursor.entries, cursor.closingModels);
        if (coverage.count)
          result.warnings.push(`${tenant.code}: ${coverage.message}.`);
        if (coverage.blocked) {
          yield* blockTenant(coverage.message, null);
          break;
        }
        const openingUnreadable = urgiisUnreadableModelCoverage(
          cursor.entries,
          tenant,
        );
        const unreadable = openingUnreadable.blocked
          ? openingUnreadable
          : urgiisUnreadableModelCoverage(
              cursor.entries,
              tenant,
              cursor.closingModels,
            );
        if (unreadable.count)
          result.warnings.push(`${tenant.code}: ${unreadable.message}.`);
        if (unreadable.blocked) {
          yield* blockTenant(unreadable.message, null);
          break;
        }
        const cursorEntries = cursor.entries;
        const acceptedAt = now;
        const assessed = yield* boundary("snapshot " + tenant.code, () => {
          const snapshot = urgiisTenantSnapshot(tenant, cursorEntries);
          validateUrgiisSnapshot(snapshot, tenant, unreadable.count);
          if (
            cursorEntries.some(
              (e) =>
                e.kind === "model" &&
                e.freshness.kind !== "read" &&
                e.freshness.kind !== "unreadable" &&
                acceptedAt - e.freshness.readAt >= URGIIS_SWEEP_MS,
            )
          )
            throw new Error(
              "IIS carried model evidence reached seven days; restore the failing page before publishing",
            );
          return snapshot;
        }).pipe(Effect.either);
        if (assessed._tag === "Left") {
          yield* blockTenant(assessed.left.message, null);
          break;
        }
        const snapshot = assessed.right;
        census = yield* boundary("accept census", () =>
          UrgiisCensus.accept(census, tenant, cursorEntries, acceptedAt),
        );
        result.checkpointState = census;
        const count = snapshot.vehicles.length;
        if (options.onYards)
          yield* options.onYards(
            UrgiisTenant.yards(tenant).map((y) => ({ ...y })),
          );
        yield* options.onBatch(snapshot.vehicles.map((v) => ({ ...v })));
        result.count += count;
        for (const k of [
          "recordsProcessed",
          "recordsExcluded",
          "recordsRejected",
          "duplicateVehicles",
        ] as const)
          result.accounting[k] += snapshot.accounting[k];
        result.observedVins.push(...snapshot.observedVins);
        result.warnings.push(
          `${tenant.yard.name}: ${count} accepted, ${snapshot.accounting.recordsRejected} rejected, ${snapshot.accounting.recordsExcluded} explicitly excluded.`,
        );
        const deferred = cursor.entries.filter(
          (e) => e.kind === "model" && e.freshness.kind === "deferred",
        ).length;
        cursor = yield* boundary("next tenant checkpoint", () =>
          UrgiisCursor.nextTenant(
            cursor,
            {
              code: tenant.code,
              accepted: count,
              ...(deferred > 0 ? { deferred } : {}),
              ...(unreadable.slugs.length > 0
                ? {
                    unreadableModels: unreadable.slugs,
                    readModels: unreadable.readModels,
                  }
                : {}),
            },
            tenants,
            urgiisFingerprint(census),
          ),
        );
        // One validated tenant per chunk, keeping callback and checkpoint sizes bounded.
        break;
      }

      if (
        cursor.requests >= URGIIS_MAX_REQUESTS ||
        cursor.bytes > 8 * 1024 * 1024 * 1024 - 4 * 1024 * 1024
      )
        return yield* Effect.fail(
          urgiisError(
            "whole-run budget",
            "Native graph incomplete at request/body limit",
          ),
        );
      const revalidation =
        cursor.phase === "opening" ? cursor.revalidation : undefined;
      if (revalidation) {
        // Recheck a failed model's prior cards, one detail page per request,
        // before any other page. The cursor keeps the progress across chunks.
        const index = tasks.findIndex(
          (t) => t.kind === "model" && t.url === revalidation.url,
        );
        const model = tasks[index];
        const plan = model
          ? urgiisRevalidationCars(
              model,
              cursor.entries,
              previousTenant,
              tenant,
            )
          : undefined;
        if (!model || !plan || revalidation.checked > plan.cars.length)
          return yield* Effect.fail(
            urgiisError(
              "revalidation checkpoint",
              `${revalidation.url} is being rechecked on its cars' detail pages, but the accepted census no longer holds the ${revalidation.checked} prior cards already checked. Restart this run so the tenant is read from its owner page`,
            ),
          );
        // Every change below replaces this frontier in one checkpoint.
        const frontier = cursor.entries;
        const repairDetails = cursor.repairDetails;
        const place = (entry: UrgiisEntry) =>
          index < frontier.length
            ? frontier.map((e, i) => (i === index ? entry : e))
            : [...frontier, entry];
        // Without a complete recheck the failed page is handled as before: its
        // prior donors carry as deferred while young enough, or the tenant
        // stops. `bytes` is the last request's body, or null for none.
        const fallBack = (reason: string, bytes: number | null) =>
          Effect.gen(function* () {
            const deferred = urgiisDefer(
              model,
              frontier,
              previousTenant,
              now,
              carry,
            );
            if (!deferred)
              return yield* blockTenant(
                `${model.url} ${revalidation.cause}; rechecking its cars on their detail pages failed (${reason}), and no eligible prior model evidence can be carried. Prior tenant inventory is preserved.`,
                bytes,
              );
            const entries = place(deferred);
            const nextPhase = phaseOf(entries);
            cursor = yield* boundary("deferred model checkpoint", () =>
              UrgiisCursor.checkpoint(
                {
                  ...cursor,
                  entries,
                  asOf: now,
                  requests: cursor.requests + (bytes === null ? 0 : 1),
                  bytes: cursor.bytes + (bytes ?? 0),
                  failedReads: undefined,
                  revalidation: undefined,
                  repairDetails:
                    nextPhase === "opening" ? repairDetails : undefined,
                  phase: nextPhase,
                },
                tenants,
              ),
            );
            unsealed = false;
            if (bytes !== null) result.pagesProcessed++;
            result.warnings.push(
              `${tenant.code}: ${model.url} ${revalidation.cause}; retaining donors read at ${new Date(deferred.freshness.readAt).toISOString()} because rechecking its cars on their detail pages failed (${reason}). Retry next run; publication stops at seven days.`,
            );
          });
        const car = plan.cars[revalidation.checked];
        if (!car) {
          const outcome = urgiisRevalidated(
            model,
            plan.cars,
            revalidation.listed,
            cursor.entries,
            previousTenant,
            now,
          );
          if (outcome.kind === "incomplete") {
            yield* fallBack(outcome.reason, null);
            break;
          }
          const entries = place(outcome.entry);
          const nextPhase = phaseOf(entries);
          cursor = yield* boundary("revalidated model checkpoint", () =>
            UrgiisCursor.checkpoint(
              {
                ...cursor,
                entries,
                asOf: now,
                failedReads: undefined,
                revalidation: undefined,
                repairDetails:
                  nextPhase === "opening" ? repairDetails : undefined,
                phase: nextPhase,
              },
              tenants,
            ),
          );
          unsealed = false;
          result.warnings.push(
            `${tenant.code}: ${model.url} ${revalidation.cause}; rechecked its ${plan.cars.length} prior cars on their detail pages: ${revalidation.listed.length} still listed, ${outcome.gone} gone${plan.unconfirmable ? `, ${plan.unconfirmable} cards without a detail link dropped` : ""}.`,
          );
          continue;
        }
        if (result.pagesProcessed >= budget) break;
        const attempt =
          (cursor.failedReads?.url === car.url
            ? cursor.failedReads.attempts
            : 0) + 1;
        const read = yield* options.readPage(car.url, tenant).pipe(
          Effect.locally(urgiisInitialOpeningRead, false),
          Effect.map(Either.right),
          // A failed read whose retry was deferred counts as an attempt, so
          // contention cannot hold the recheck on one car: rereads and the
          // fallback both checkpoint progress.
          Effect.catchAll((error) =>
            ProviderChunkClock.isDeferral(error)
              ? Effect.fail(error)
              : Effect.succeed(Either.left(error)),
          ),
          ProviderChunkClock.unlessDeferred(cursor !== resumedCursor),
        );
        if (Option.isNone(read)) break;
        const response = read.value;
        if (response._tag === "Left") {
          if (response.left.kind === "receipt") {
            yield* blockTenant(response.left.message, null);
            break;
          }
          const paused = yield* pauseFor(response.left);
          if (paused) return paused;
          // A sold/removed car's detail page can answer HTTP 404/410 (`missing`)
          // instead of the 200 "No Results.." template. Treat it as gone cleanly
          // without retrying across chunks or failing revalidation.
          if (response.left.kind === "missing") {
            const { checked, listed } = revalidation;
            cursor = yield* boundary("revalidation checkpoint", () =>
              UrgiisCursor.checkpoint(
                {
                  ...cursor,
                  asOf: now,
                  requests: cursor.requests + 1,
                  failedReads: undefined,
                  revalidation: {
                    ...revalidation,
                    checked: checked + 1,
                    listed,
                  },
                },
                tenants,
              ),
            );
            unsealed = false;
            result.pagesProcessed++;
            continue;
          }
          yield* response.left.kind === "blocked"
            ? blockTenant(response.left.message, 0)
            : attempt < URGIIS_PAGE_ATTEMPTS
              ? readAgain(car.url, attempt, response.left.message, 0)
              : fallBack(
                  `${car.url} failed in ${attempt} separate chunks: ${response.left.message}`,
                  0,
                );
          break;
        }
        const raw = response.right;
        const bytes = Buffer.byteLength(raw);
        if (
          !iisDeclaresSupplier(raw, tenant) &&
          attempt < URGIIS_PAGE_ATTEMPTS
        ) {
          yield* readAgain(
            car.url,
            attempt,
            "The page declares no supplier (var urgid), so it cannot be attributed.",
            bytes,
          );
          break;
        }
        const presence = yield* boundary("detail page " + car.url, () =>
          urgiisDetailPresence(raw, tenant, { ...car, vins: car.record.vins }),
        ).pipe(Effect.either);
        if (presence._tag === "Left") {
          yield* fallBack(presence.left.message, bytes);
          break;
        }
        const { checked, listed } = revalidation;
        cursor = yield* boundary("revalidation checkpoint", () =>
          UrgiisCursor.checkpoint(
            {
              ...cursor,
              asOf: now,
              requests: cursor.requests + 1,
              bytes: cursor.bytes + bytes,
              failedReads: undefined,
              revalidation: {
                ...revalidation,
                checked: checked + 1,
                listed:
                  presence.right === "listed" ? [...listed, checked] : listed,
              },
            },
            tenants,
          ),
        );
        unsealed = false;
        result.pagesProcessed++;
        continue;
      }
      type WorkingCursor = Exclude<UrgiisCursor, { phase: "complete" }>;
      const startClosingRepair = (
        baseState: WorkingCursor,
        fetchedMenus: readonly UrgiisEntry[],
      ) => ({
        ...baseState,
        closed: 0,
        badgeDrift: { makes: 0, models: 0 },
        closingModels: undefined,
        closingChangedMenus: undefined,
        closingDrift: undefined,
        closingRepair: {
          stage: "makes" as const,
          pendingMenus: [],
          fetchedMenus: [...fetchedMenus],
        },
      });
      const closingTasks = tasks.filter(
        (t) => t.kind === "owner" || t.kind === "makes" || t.kind === "menu",
      );
      if (
        cursor.phase === "closing" &&
        !cursor.closingRepair &&
        cursor.closingDrift?.removedMakePaths.length
      ) {
        const removed = new Set(cursor.closingDrift.removedMakePaths);
        const closingCursor = cursor;
        let skipped = closingCursor.closed;
        while (skipped < closingTasks.length) {
          const candidate = closingTasks[skipped];
          if (candidate?.kind === "menu" && removed.has(candidate.make.path))
            skipped++;
          else break;
        }
        if (skipped !== closingCursor.closed) {
          cursor = yield* boundary("closing removed make skip checkpoint", () =>
            UrgiisCursor.checkpoint(
              skipped >= closingTasks.length
                ? startClosingRepair(
                    closingCursor,
                    closingCursor.closingChangedMenus ?? [],
                  )
                : { ...closingCursor, closed: skipped },
              tenants,
            ),
          );
          unsealed = false;
          continue;
        }
      }
      const activeRepair =
        cursor.phase === "closing" ? cursor.closingRepair : undefined;
      type ActiveTask =
        | UrgiisTask
        | { kind: "vanished"; url: string; path: string };
      const repairTask: ActiveTask | undefined = activeRepair
        ? activeRepair.stage === "makes"
          ? { kind: "makes", url: tenant.origin + tenant.makesPath }
          : activeRepair.stage === "menus" && activeRepair.pendingMenus[0]
            ? {
                kind: "menu",
                url: tenant.origin + activeRepair.pendingMenus[0].path,
                make: activeRepair.pendingMenus[0],
              }
            : activeRepair.stage === "vanished" &&
                activeRepair.pendingVanished?.[0]
              ? {
                  kind: "vanished",
                  url: tenant.origin + activeRepair.pendingVanished[0],
                  path: activeRepair.pendingVanished[0],
                }
              : undefined
        : undefined;
      const repairIndex = cursor.entries.findIndex(
        (e) => e.kind === "model" && e.freshness.kind === "repair",
      );
      const pendingIndex = cursor.entries.findIndex(
        (e) => e.kind === "model" && e.freshness.kind === "retry",
      );
      const nextTask: ActiveTask | undefined =
        cursor.phase === "closing"
          ? (repairTask ?? closingTasks[cursor.closed])
          : tasks[cursor.entries.length];
      // Reread closing-repair models first, then retry ordinary empty pages,
      // before seller requests or closing. Pending entries survive chunks.
      const repairing =
        cursor.phase === "opening" &&
        repairIndex >= 0 &&
        nextTask?.kind !== "model";
      const retrying =
        !repairing &&
        cursor.phase === "opening" &&
        pendingIndex >= 0 &&
        nextTask?.kind !== "model";
      const replaceIndex = repairing
        ? repairIndex
        : retrying
          ? pendingIndex
          : -1;
      const task: ActiveTask | undefined = repairing
        ? tasks[repairIndex]
        : retrying
          ? tasks[pendingIndex]
          : nextTask;
      if (!task)
        return yield* Effect.fail(
          urgiisError(
            "next task",
            "Contiguous native frontier has no next task",
          ),
        );
      const attempt =
        (cursor.failedReads?.url === task.url
          ? cursor.failedReads.attempts
          : 0) + 1;
      // A failed model page whose prior cards can be rechecked on their detail
      // pages starts that recheck instead of deferring, and persists it before
      // any further request. False when it cannot be rechecked.
      const startRevalidation = (cause: string, bytes: number) =>
        Effect.gen(function* () {
          const plan =
            cursor.phase === "opening" && task.kind !== "vanished"
              ? urgiisRevalidationCars(
                  task,
                  cursor.entries,
                  previousTenant,
                  tenant,
                )
              : undefined;
          if (!plan) return false;
          cursor = yield* boundary("revalidation checkpoint", () =>
            UrgiisCursor.checkpoint(
              {
                ...cursor,
                asOf: now,
                requests: cursor.requests + 1,
                bytes: cursor.bytes + bytes,
                failedReads: undefined,
                revalidation: {
                  url: task.url,
                  cause: cause.slice(0, 4000),
                  checked: 0,
                  listed: [],
                },
              },
              tenants,
            ),
          );
          unsealed = false;
          result.pagesProcessed++;
          result.warnings.push(
            `${tenant.code}: ${task.url} ${cause}; rechecking its ${plan.cars.length} prior cars one detail page at a time.`,
          );
          return true;
        });
      const reusedRepairDetail =
        cursor.phase === "opening" &&
        !retrying &&
        !repairing &&
        task.kind === "detail" &&
        cursor.repairDetails?.length
          ? reuseUrgiisRepairDetail(task, cursor.entries, cursor.repairDetails)
          : undefined;
      const carried =
        reusedRepairDetail ??
        (cursor.phase === "opening" &&
        !retrying &&
        !repairing &&
        task.kind !== "vanished"
          ? urgiisCarry(task, cursor.entries, previousTenant, now, carry)
          : undefined);
      if (carried) {
        const entries = [...cursor.entries, carried];
        const nextPhase = phaseOf(entries);
        const remainingDetails =
          nextPhase !== "opening"
            ? undefined
            : reusedRepairDetail && cursor.repairDetails
              ? cursor.repairDetails.filter((d) => d.entry.url !== carried.url)
              : cursor.repairDetails;
        cursor = {
          ...cursor,
          entries,
          repairDetails: remainingDetails?.length
            ? remainingDetails
            : undefined,
          asOf: Math.max(now, cursor.asOf ?? now),
          phase: nextPhase,
        };
        unsealed = true;
        continue;
      }
      if (result.pagesProcessed >= budget) break;
      // One 90-second model (with its retries) fits the chunk deadline. Do not
      // begin it after other requests have already consumed this chunk's budget.
      if (
        !options.boundedPages &&
        task.kind === "model" &&
        tenant.requestTimeoutMs > 60_000 &&
        result.pagesProcessed > 0
      )
        break;
      // A frontier model failure that completes the streak stops the tenant.
      // Later retries reread pages that already failed, so they neither add
      // to the streak nor end it.
      const endsStreak =
        task.kind === "model" &&
        !retrying &&
        urgiisModelFailureStreak(cursor.entries) + 1 >=
          URGIIS_MODEL_FAILURE_STREAK;
      const streakMessage = `${URGIIS_MODEL_FAILURE_STREAK} model pages failed in a row; stopping the tenant crawl rather than probing every page through an outage. Prior tenant inventory is preserved.`;
      // A deferred turn is not a provider failure. After this chunk advanced
      // it returns the last checkpoint; before that it escapes unwrapped and
      // defers the chunk. A failed read whose retry was deferred counts as a
      // failure only where the model can defer and carry its donors, or have
      // its prior cars rechecked, so a failing model page cannot stall the
      // census; elsewhere, including a model without prior evidence, it
      // defers too.
      const carriesFailedModel =
        task.kind === "model" &&
        cursor.phase === "opening" &&
        !repairing &&
        !endsStreak &&
        (urgiisDefer(task, cursor.entries, previousTenant, now, carry) !==
          undefined ||
          urgiisRevalidationCars(
            task,
            cursor.entries,
            previousTenant,
            tenant,
          ) !== undefined);
      const isBoatOpeningInitialPage =
        tenant.transport === "boat" &&
        cursor.phase === "opening" &&
        cursor.entries.length === 0 &&
        task.kind === "owner";
      const read = yield* options.readPage(task.url, tenant).pipe(
        Effect.locally(urgiisInitialOpeningRead, isBoatOpeningInitialPage),
        Effect.map(Either.right),
        Effect.catchAll((error) =>
          ProviderChunkClock.isDeferral(error)
            ? Effect.fail(error)
            : error.retryDeferred && !carriesFailedModel
              ? Effect.fail(error.retryDeferred)
              : Effect.succeed(Either.left(error)),
        ),
        ProviderChunkClock.unlessDeferred(cursor !== resumedCursor),
      );
      // A failed read of this page: it blocks the tenant, is read again in the
      // next chunk, or (for a model page) rechecks or defers its prior donors.
      // `bytes` is the failed request's body.
      const failRead = (error: UrgiisError, bytes: number) =>
        Effect.gen(function* () {
          const failedAt = now;
          const recordBoatInitialBlock = () =>
            Effect.gen(function* () {
              yield* blockTenant(
                `${URGIIS_BOAT_INITIAL_PAGE_BLOCK_PREFIX} ${error.message}`,
                bytes,
              );
              const trippedBy = boatCircuitBreakerTrip(
                cursor.completed,
                [],
                tenants,
              );
              if (trippedBy !== null) {
                while (cursor.phase !== "complete") {
                  const upcoming = tenants[cursor.completed.length];
                  if (
                    !upcoming ||
                    upcoming.transport !== "boat" ||
                    cursor.entries.length > 0
                  )
                    break;
                  const reason = boatCircuitBreakerReason(trippedBy);
                  cursor = yield* boundary(
                    "boat circuit breaker checkpoint",
                    () =>
                      UrgiisCursor.nextTenant(
                        cursor,
                        { code: upcoming.code, blocked: reason },
                        tenants,
                        urgiisFingerprint(census),
                      ),
                  );
                  unsealed = false;
                  result.checkpointState = census;
                  result.warnings.push(`${upcoming.code}: ${reason}`);
                }
              }
            });
          if (isBoatOpeningInitialPage && error.kind === "boat-browser") {
            if (attempt < URGIIS_BOAT_BROWSER_ATTEMPTS) {
              return yield* readAgain(
                task.url,
                attempt,
                error.message,
                bytes,
                URGIIS_BOAT_BROWSER_ATTEMPTS,
              );
            }
            yield* recordBoatInitialBlock();
            return;
          }
          const boatInitialFailure =
            isBoatOpeningInitialPage && isBoatInitialPageFailure(error);
          if (boatInitialFailure) {
            yield* recordBoatInitialBlock();
            return;
          }
          const retryBoatClosing403 =
            tenant.transport === "boat" &&
            cursor.phase === "closing" &&
            error.kind === "blocked" &&
            error.status === 403 &&
            error.retryAfterMs <= 0 &&
            !error.readerStopped;
          if (
            (error.kind === "blocked" && !retryBoatClosing403) ||
            error.kind === "receipt"
          )
            return yield* blockTenant(error.message, bytes);
          if (endsStreak)
            return yield* blockTenant(
              `${streakMessage} ${error.message}`,
              bytes,
            );
          const opening = cursor.phase === "opening" ? cursor : undefined;
          // A car whose own page is gone only loses its seller evidence, so it
          // is left out like any car without one and read again next run. Many
          // such cars still fail the tenant's rejection limit. Lentini's 3,381
          // cars were blocked by one new arrival's 404 on December 25, 2026.
          if (
            opening &&
            task.kind === "detail" &&
            error.kind === "missing" &&
            attempt >= URGIIS_PAGE_ATTEMPTS
          ) {
            // Zero bytes would mark this as evidence carried from an earlier run.
            const read = Math.max(1, bytes);
            const entries: UrgiisEntry[] = [
              ...opening.entries,
              {
                url: task.url,
                bytes: read,
                kind: "detail",
                seller: null,
                readAt: failedAt,
              },
            ];
            const nextPhase = phaseOf(entries);
            cursor = yield* boundary("missing car page checkpoint", () =>
              UrgiisCursor.checkpoint(
                {
                  ...opening,
                  entries,
                  asOf: failedAt,
                  requests: opening.requests + 1,
                  bytes: opening.bytes + read,
                  failedReads: undefined,
                  repairDetails:
                    nextPhase === "opening" ? opening.repairDetails : undefined,
                  phase: nextPhase,
                },
                tenants,
              ),
            );
            unsealed = false;
            result.pagesProcessed++;
            result.warnings.push(
              `${tenant.code}: ${task.url} was missing in ${attempt} separate chunks, so this car is left out. ${error.message}`,
            );
            return;
          }
          // During closing self-repair, never fall back to yesterday's census:
          // a car moved into this model today would be silently dropped.
          if (repairing) {
            return yield* attempt < URGIIS_PAGE_ATTEMPTS
              ? readAgain(task.url, attempt, error.message, bytes)
              : blockTenant(
                  `${task.url} failed during closing self-repair in ${attempt} separate chunks. ${error.message}`,
                  bytes,
                );
          }
          const deferred =
            opening &&
            task.kind !== "vanished" &&
            urgiisDefer(task, opening.entries, previousTenant, failedAt, carry);
          // Evidence too old to defer gets its chunk rereads first: a page that
          // recovers costs one request, its recheck one per car.
          if (
            (deferred || attempt >= URGIIS_PAGE_ATTEMPTS) &&
            (yield* startRevalidation(
              `failed after retries (${error.message})`,
              bytes,
            ))
          )
            return;
          if (!opening || !deferred)
            return yield* attempt < URGIIS_PAGE_ATTEMPTS
              ? readAgain(task.url, attempt, error.message, bytes)
              : blockTenant(
                  `${task.url} failed in ${attempt} separate chunks. ${error.message}`,
                  bytes,
                );
          const entries =
            replaceIndex >= 0
              ? opening.entries.map((e, i) =>
                  i === replaceIndex ? deferred : e,
                )
              : [...opening.entries, deferred];
          const nextPhase = phaseOf(entries);
          cursor = yield* boundary("deferred model checkpoint", () =>
            UrgiisCursor.checkpoint(
              {
                ...opening,
                entries,
                asOf: failedAt,
                requests: opening.requests + 1,
                bytes: opening.bytes + bytes,
                failedReads: undefined,
                repairDetails:
                  nextPhase === "opening" ? opening.repairDetails : undefined,
                phase: nextPhase,
              },
              tenants,
            ),
          );
          unsealed = false;
          result.pagesProcessed++;
          result.warnings.push(
            `${tenant.code}: ${task.url} failed after retries (${error.message}); retaining model donors read at ${new Date(deferred.freshness.readAt).toISOString()}. Retry next run; publication stops at seven days.`,
          );
        });
      const finishRepair = (
        baseState: WorkingCursor,
        freshMakes: UrgiisDirectoryEntry,
        fetchedMenus: readonly UrgiisDirectoryEntry[],
        readAt: number,
      ) =>
        Effect.gen(function* () {
          const applied = yield* boundary("closing repair splice", () =>
            applyUrgiisClosingRepair(
              baseState.entries,
              tenant,
              freshMakes,
              fetchedMenus,
              readAt,
            ),
          );
          const nextPhase = phaseOf(applied.entries);
          cursor = yield* boundary("closing repair checkpoint", () =>
            UrgiisCursor.checkpoint(
              {
                ...baseState,
                entries: applied.entries,
                phase: nextPhase,
                closed: 0,
                closingRepairs: (baseState.closingRepairs ?? 0) + 1,
                closingRepair: undefined,
                closingDrift: undefined,
                closingChangedMenus: undefined,
                badgeDrift: { makes: 0, models: 0 },
                closingModels: undefined,
                repairDetails:
                  nextPhase === "opening" && applied.repairDetails.length > 0
                    ? applied.repairDetails
                    : undefined,
              },
              tenants,
            ),
          );
          const parts = [
            applied.addedModels.length
              ? `added ${applied.addedModels.length}`
              : "",
            applied.changedModels.length
              ? `changed ${applied.changedModels.length}`
              : "",
            applied.removedModels.length
              ? `removed ${applied.removedModels.length}`
              : "",
          ].filter(Boolean);
          result.warnings.push(
            `${tenant.code}: closing graph changed; repaired ${fetchedMenus.length} menu(s) and scheduled ${applied.addedModels.length + applied.changedModels.length} model reread(s) (${parts.join(", ") || "directory order updated"}) before repeating closing check (round ${(baseState.closingRepairs ?? 0) + 1} of ${URGIIS_MAX_CLOSING_REPAIRS}).`,
          );
        });
      const advanceVanishedRepair = (
        baseState: WorkingCursor,
        readAt: number,
      ) =>
        Effect.gen(function* () {
          const repair =
            baseState.phase === "closing" ? baseState.closingRepair : undefined;
          if (
            !repair ||
            repair.stage !== "vanished" ||
            repair.makes?.kind !== "makes"
          )
            return yield* blockTenant(
              urgiisError(
                "closing graph drift",
                "Closing self-repair vanished check lost its repair state",
              ).message,
              0,
            );
          const remaining = (repair.pendingVanished ?? []).slice(1);
          if (remaining.length === 0) {
            const fetchedMenus = repair.fetchedMenus.filter(
              (m): m is UrgiisDirectoryEntry => m.kind === "menu",
            );
            yield* finishRepair(baseState, repair.makes, fetchedMenus, readAt);
          } else {
            cursor = yield* boundary("closing repair vanished checkpoint", () =>
              UrgiisCursor.checkpoint(
                {
                  ...baseState,
                  closingRepair: {
                    ...repair,
                    pendingVanished: remaining,
                  },
                },
                tenants,
              ),
            );
          }
        });
      if (Option.isNone(read)) break;
      const response = read.value;
      if (response._tag === "Left") {
        const paused = yield* pauseFor(response.left);
        if (paused) return paused;
        if (task.kind === "vanished") {
          if (response.left.kind === "missing") {
            const base = {
              ...cursor,
              failedReads: undefined,
              asOf: now,
              requests: cursor.requests + 1,
            };
            yield* advanceVanishedRepair(base, now);
            unsealed = false;
            result.pagesProcessed++;
            continue;
          }
          const retryBoatClosing403 =
            tenant.transport === "boat" &&
            response.left.kind === "blocked" &&
            response.left.status === 403 &&
            response.left.retryAfterMs <= 0 &&
            !response.left.readerStopped;
          if (
            (response.left.kind === "blocked" && !retryBoatClosing403) ||
            response.left.kind === "receipt" ||
            response.left.kind === "identity"
          ) {
            yield* blockTenant(
              `vanished model ${task.path} check failed: ${response.left.message}`,
              0,
            );
            break;
          }
          yield* attempt < URGIIS_PAGE_ATTEMPTS
            ? readAgain(
                task.url,
                attempt,
                `vanished model ${task.path} check failed: ${response.left.message}`,
                0,
              )
            : blockTenant(
                `vanished model ${task.path} check failed in ${attempt} separate chunks: ${response.left.message}`,
                0,
              );
          break;
        }
        yield* failRead(response.left, 0);
        // Persist this failed-page frontier before any further network work.
        break;
      }
      const raw = response.right;
      if (!iisDeclaresSupplier(raw, tenant) && attempt < URGIIS_PAGE_ATTEMPTS) {
        // Production saw one such page each at Linder's and Chuckran; both
        // declared their supplier on the next read. A page that still declares
        // none on the last attempt fails the supplier check below: a model
        // page then fails like an HTTP error, any other page blocks the tenant.
        yield* readAgain(
          task.url,
          attempt,
          "The page declares no supplier (var urgid), so it cannot be attributed.",
          Buffer.byteLength(raw),
        );
        break;
      }
      if (task.kind === "vanished") {
        const bytes = Buffer.byteLength(raw);
        const parsedVanished = yield* boundary(
          "parse vanished " + task.url,
          () => iisCards(raw, tenant, "model"),
        ).pipe(Effect.either);
        if (parsedVanished._tag === "Left") {
          yield* blockTenant(
            `vanished model ${task.path} check failed: ${parsedVanished.left.message}`,
            bytes,
          );
          break;
        }
        if (parsedVanished.right.records.length > 0) {
          yield* blockTenant(
            `vanished model ${task.path} still serves ${parsedVanished.right.records.length} car(s); preserving prior inventory`,
            bytes,
          );
          break;
        }
        const base = {
          ...cursor,
          failedReads: undefined,
          asOf: now,
          requests: cursor.requests + 1,
          bytes: cursor.bytes + bytes,
        };
        yield* advanceVanishedRepair(base, now);
        unsealed = false;
        result.pagesProcessed++;
        continue;
      }
      const readAt = now;
      // Closing can schedule this retry even when the opening badge was one.
      const parsed = yield* boundary("parse " + task.url, () =>
        parseEntry(
          raw,
          retrying && task.kind === "model"
            ? {
                ...task,
                model: {
                  ...task.model,
                  count: Math.max(task.model.count, URGIIS_EMPTY_MODEL_MINIMUM),
                },
              }
            : task,
          tenant,
          readAt,
        ),
      ).pipe(Effect.either);
      if (parsed._tag === "Left") {
        // A model page that still declares no supplier is a failed read, as
        // Linder's NISSAN/MURANO was in three reads on Nov 28; the owner page
        // read first has already shown this tenant's identity. Any other
        // page, or one declaring another supplier, blocks the tenant.
        yield* task.kind === "model" && !iisDeclaresSupplier(raw, tenant)
          ? failRead(
              urgiisError(
                "parse " + task.url,
                `the page declared no supplier (var urgid) in ${attempt} reads`,
              ),
              Buffer.byteLength(raw),
            )
          : blockTenant(parsed.left.message, Buffer.byteLength(raw));
        break;
      }
      let entry = parsed.right;
      if (
        endsStreak &&
        entry.kind === "model" &&
        entry.freshness.kind === "retry"
      ) {
        yield* blockTenant(
          `${streakMessage} ${task.url} returned an explicit empty result.`,
          Buffer.byteLength(raw),
          {
            extraRetry: {
              url: task.url,
              readAt: new Date(entry.freshness.readAt).toISOString(),
              badge: task.kind === "model" ? task.model.count : 0,
            },
          },
        );
        break;
      }
      if (
        repairing &&
        entry.kind === "model" &&
        entry.freshness.kind === "retry"
      ) {
        const bytes = Buffer.byteLength(raw);
        yield* attempt < URGIIS_PAGE_ATTEMPTS
          ? readAgain(
              task.url,
              attempt,
              "Model page returned an explicit empty result during closing self-repair.",
              bytes,
            )
          : blockTenant(
              `${task.url} returned an explicit empty result during closing self-repair in ${attempt} separate chunks; preserving prior inventory.`,
              bytes,
              {
                extraRetry: {
                  url: task.url,
                  readAt: new Date(entry.freshness.readAt).toISOString(),
                  badge: task.kind === "model" ? task.model.count : 0,
                },
              },
            );
        break;
      }
      if (
        retrying &&
        entry.kind === "model" &&
        entry.freshness.kind === "retry"
      ) {
        if (
          yield* startRevalidation(
            "remains explicitly empty after a later retry",
            Buffer.byteLength(raw),
          )
        )
          break;
        const deferred = urgiisDefer(
          task,
          cursor.entries,
          previousTenant,
          now,
          carry,
        );
        if (deferred) {
          entry = deferred;
          result.warnings.push(
            `${tenant.code}: ${task.url} remains explicitly empty after a later retry; retaining donors read at ${new Date(deferred.freshness.readAt).toISOString()}. Retry next run; age bound unchanged.`,
          );
        } else {
          const candidateUnreadable = urgiisUnreadableModelCoverage(
            cursor.entries,
            tenant,
            undefined,
            task.url,
          );
          if (candidateUnreadable.blocked) {
            yield* blockTenant(
              `${task.url} still returns an explicit empty result after a later retry; ${candidateUnreadable.message}. Prior tenant inventory is preserved.`,
              Buffer.byteLength(raw),
              {
                extraRetry: {
                  url: task.url,
                  readAt: new Date(entry.freshness.readAt).toISOString(),
                  badge: task.kind === "model" ? task.model.count : 0,
                },
              },
            );
            break;
          }
          entry = {
            ...entry,
            records: [],
            freshness: { kind: "unreadable", readAt },
          };
          result.warnings.push(
            `${tenant.code}: ${task.url} (badge ${task.kind === "model" ? task.model.count : 0}) remains explicitly empty after a later retry; marking model unreadable so existing cars for this model are preserved while the rest of the yard publishes.`,
          );
        }
      }

      const state = cursor;
      const base = {
        ...state,
        failedReads: undefined,
        asOf: readAt,
        requests: state.requests + 1,
        bytes: state.bytes + Buffer.byteLength(raw),
      };
      if (state.phase === "closing" && state.closingRepair) {
        const repair = state.closingRepair;
        const advanceAfterMenus = (
          freshMakes: UrgiisDirectoryEntry,
          fetchedMenus: readonly UrgiisDirectoryEntry[],
        ) =>
          Effect.gen(function* () {
            const vanished = yield* boundary(
              "closing repair vanished models",
              () =>
                urgiisClosingVanishedModels(
                  state.entries,
                  tenant,
                  freshMakes,
                  fetchedMenus,
                ),
            );
            if (vanished.length > 0) {
              cursor = yield* boundary("closing repair vanished queue", () =>
                UrgiisCursor.checkpoint(
                  {
                    ...base,
                    closingRepair: {
                      stage: "vanished",
                      makes: freshMakes,
                      pendingMenus: [],
                      fetchedMenus: [...fetchedMenus],
                      pendingVanished: vanished,
                    },
                  },
                  tenants,
                ),
              );
            } else {
              yield* finishRepair(base, freshMakes, fetchedMenus, readAt);
            }
          });
        if (repair.stage === "makes" && entry.kind === "makes") {
          const existingMenus = repair.fetchedMenus.filter(
            (m): m is UrgiisDirectoryEntry => m.kind === "menu",
          );
          const pendingMenus = urgiisClosingRepairMenus(
            state.entries,
            tenant,
            entry,
            existingMenus,
          );
          if (pendingMenus.length === 0) {
            yield* advanceAfterMenus(entry, existingMenus);
          } else {
            cursor = yield* boundary("closing repair makes checkpoint", () =>
              UrgiisCursor.checkpoint(
                {
                  ...base,
                  closingRepair: {
                    stage: "menus",
                    makes: entry,
                    pendingMenus,
                    fetchedMenus: existingMenus,
                  },
                },
                tenants,
              ),
            );
          }
        } else if (
          repair.stage === "menus" &&
          entry.kind === "menu" &&
          repair.makes?.kind === "makes"
        ) {
          const openingMenu = state.entries.find(
            (e) => e.kind === "menu" && e.url === entry.url,
          );
          const capBreach = findClosingCapBreach(
            openingMenu,
            entry,
            state.entries,
          );
          if (capBreach) {
            yield* blockTenant(
              urgiisError(
                "closing graph drift",
                `${capBreach}; inspect the captures; prior inventory is preserved`,
              ).message,
              Buffer.byteLength(raw),
            );
            break;
          }
          const fetchedMenus = [
            ...repair.fetchedMenus.filter(
              (m): m is UrgiisDirectoryEntry =>
                m.kind === "menu" && m.url !== entry.url,
            ),
            entry,
          ];
          const remaining = repair.pendingMenus.slice(1);
          if (remaining.length === 0) {
            yield* advanceAfterMenus(repair.makes, fetchedMenus);
          } else {
            cursor = yield* boundary("closing repair menu checkpoint", () =>
              UrgiisCursor.checkpoint(
                {
                  ...base,
                  closingRepair: {
                    stage: "menus",
                    makes: repair.makes,
                    pendingMenus: remaining,
                    fetchedMenus,
                  },
                },
                tenants,
              ),
            );
          }
        } else {
          yield* blockTenant(
            urgiisError(
              "closing graph drift",
              "Closing self-repair received an unexpected directory page",
            ).message,
            Buffer.byteLength(raw),
          );
          break;
        }
      } else if (state.phase === "closing") {
        const opening = state.entries.find(
          (e) => e.url === entry.url && e.kind === entry.kind,
        );
        const closing = urgiisClosingEvidence(
          opening,
          entry,
          state.entries,
          state.badgeDrift ?? { makes: 0, models: 0 },
        );
        const canRepair =
          (state.closingRepairs ?? 0) < URGIIS_MAX_CLOSING_REPAIRS;
        const nextChangedMenus =
          canRepair &&
          entry.kind === "menu" &&
          urgiisMenuControlsChanged(opening, entry)
            ? [
                ...(state.closingChangedMenus ?? []).filter(
                  (m) => m.url !== entry.url,
                ),
                entry,
              ]
            : state.closingChangedMenus;
        if (closing.kind === "drift") {
          if (!closing.repairable || !canRepair) {
            const label =
              closing.repairable && !canRepair
                ? "closing graph drift (still changing after self-repair)"
                : "closing graph drift";
            const detail =
              closing.repairable && !canRepair
                ? `${closing.message}; preserving prior inventory for hourly retry`
                : `${closing.message}; inspect the captures; prior inventory is preserved`;
            yield* blockTenant(
              urgiisError(label, detail).message,
              Buffer.byteLength(raw),
            );
            break;
          }
          const removedMakePaths = new Set(
            state.closingDrift?.removedMakePaths ?? [],
          );
          if (entry.kind === "makes" && opening?.kind === "makes") {
            const present = new Set(entry.controls.map((c) => c.path));
            for (const before of opening.controls) {
              if (!present.has(before.path)) removedMakePaths.add(before.path);
            }
          }
          const finishedSweep = state.closed + 1 === closingTasks.length;
          cursor = yield* boundary("closing drift checkpoint", () =>
            UrgiisCursor.checkpoint(
              finishedSweep
                ? startClosingRepair(base, nextChangedMenus ?? [])
                : {
                    ...base,
                    closed: state.closed + 1,
                    closingModels: undefined,
                    closingChangedMenus: nextChangedMenus,
                    closingDrift: {
                      removedMakePaths: [...removedMakePaths],
                    },
                  },
              tenants,
            ),
          );
        } else if (state.closingDrift) {
          const finishedSweep = state.closed + 1 === closingTasks.length;
          cursor = yield* boundary("closing drift sweep checkpoint", () =>
            UrgiisCursor.checkpoint(
              finishedSweep
                ? startClosingRepair(base, nextChangedMenus ?? [])
                : {
                    ...base,
                    closed: state.closed + 1,
                    closingModels: undefined,
                    closingChangedMenus: nextChangedMenus,
                    closingDrift: state.closingDrift,
                  },
              tenants,
            ),
          );
        } else if (closing.kind === "retry") {
          const paths = new Set(
            closing.models.map((model) => tenant.origin + model.path),
          );
          const entries = state.entries
            .filter((entry) => entry.kind !== "detail")
            .map(
              (entry): UrgiisEntry =>
                entry.kind === "model" && paths.has(entry.url)
                  ? {
                      ...entry,
                      freshness: { ...entry.freshness, kind: "retry" },
                    }
                  : entry,
            );
          // Recheck every closing control after the retry. Seller tasks must be
          // derived again because recovered donors may change their order.
          cursor = yield* boundary("closing empty retry checkpoint", () =>
            UrgiisCursor.checkpoint(
              {
                ...base,
                entries,
                phase: "opening",
                closed: 0,
                badgeDrift: { makes: 0, models: 0 },
                closingModels: undefined,
                closingChangedMenus: undefined,
              },
              tenants,
            ),
          );
          result.warnings.push(
            `${tenant.code}: ordinary empty model badges reached two during closing; retrying ${closing.models.map((model) => model.path).join(", ")} before repeating closing checks.`,
          );
          result.pagesProcessed++;
          unsealed = false;
          continue;
        } else {
          const finishedClosing = state.closed + 1 === closingTasks.length;
          cursor = yield* boundary("closing checkpoint", () =>
            UrgiisCursor.checkpoint(
              {
                ...base,
                badgeDrift: closing.badgeDrift,
                closingModels:
                  entry.kind === "menu"
                    ? [...(state.closingModels ?? []), ...entry.controls]
                    : state.closingModels,
                closingChangedMenus: finishedClosing
                  ? undefined
                  : nextChangedMenus,
                closed: state.closed + 1,
                phase: finishedClosing ? "ready" : "closing",
              },
              tenants,
            ),
          );
        }
      } else {
        const entries =
          replaceIndex >= 0
            ? state.entries.map((e, i) => (i === replaceIndex ? entry : e))
            : [...state.entries, entry];
        const nextPhase = phaseOf(entries);
        cursor = yield* boundary("opening checkpoint", () =>
          UrgiisCursor.checkpoint(
            {
              ...base,
              entries,
              repairDetails:
                nextPhase === "opening" ? state.repairDetails : undefined,
              phase: nextPhase,
            },
            tenants,
          ),
        );
      }
      unsealed = false;
      result.pagesProcessed++;
      if (entry.kind === "model" && entry.freshness.kind === "deferred") break;
    }
    return {
      ...result,
      cursor: unsealed
        ? yield* boundary("chunk checkpoint", () =>
            UrgiisCursor.checkpoint(cursor, tenants),
          )
        : cursor,
      status: cursor.phase === "complete" ? "complete" : "paused",
    } satisfies UrgiisStreamResult;
  });
}
export function streamUrgiisInventoryFromProvider<E, R>(
  options: Omit<UrgiisOptions<E, R>, "readPage">,
) {
  return streamUrgiisInventory({ ...options, readPage: readUrgiisPage });
}
