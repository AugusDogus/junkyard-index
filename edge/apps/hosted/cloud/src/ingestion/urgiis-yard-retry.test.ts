import { PgliteClient } from "@effect/sql-pglite";
import { URGIIS_TENANTS } from "@junkyard-index/crawlers/urgiis-tenant";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { describe, expect, test } from "bun:test";
import { ConfigProvider, Clock, Effect, Layer, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import {
  RunRequest,
  buildOperatorPassInput,
  createSourceProgressStore,
  decodeRunRequest,
  handleOperatorRunRequest,
  runDuePass,
  type OperatorRunDispatch,
} from "../ingestion-worker.ts";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createAlertHandoff } from "../migrations/alert-handoff.ts";
import { createAlertInbox } from "../migrations/alert-inbox.ts";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createDefaultCountReceipt } from "../migrations/default-count-receipt.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { addIngestionSourceDayFailedAttempts } from "../migrations/ingestion-source-day-failed-attempts.ts";
import { createIngestionSourceDay } from "../migrations/ingestion-source-day.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { createLiveModelCount } from "../migrations/live-model-count.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { allowSameDayOperatorRepublish } from "../migrations/same-day-operator-republish.ts";
import { createSearch } from "../migrations/search.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { verifyFromYardPoints } from "../migrations/verify-from-yard-points.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import type { CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { publishSourceCensus, seedSourceCensusBaseline } from "../publication/source.ts";
import { tenantYardCodes } from "./autonomous-coordinator.ts";
import { runSourceDailyIngestion } from "./census-driver.ts";
import {
  IngestionDay,
  type ChunkRequest,
  type ChunkResponse,
  type IngestionSourceDay,
  type SourceRunOutcome,
} from "./contracts.ts";
import {
  listSourceDays,
  recordAttemptPublished,
  recordAttemptStart,
  recordAttemptStop,
} from "./day-store.ts";
import {
  diagnosticsLatestKey,
  diagnosticsRunKey,
  readProgressCheckpoint,
  storeProgressCheckpoint,
  storeRunDiagnostics,
  type HandoffBucket,
} from "./handoff-store.ts";
import {
  HELD_LARGE_SLOT_RETRY_DELAY_MS,
  MAX_HELD_LARGE_SLOT_WAIT_MS,
  MAX_OPERATOR_URGIIS_SCOPED_RETRIES,
  OPERATOR_PASS_STATE_KEY,
  OPERATOR_URGIIS_SCOPED_RETRY_DELAY_MS,
  createOperatorPassCoordinator,
  summarizePassResult,
  type OperatorPassStatusSnapshot,
  type OperatorPassStorage,
} from "./pass-runner.ts";
import {
  CHECKPOINT_RESUME_DELAY_MS,
  CHECKPOINT_RESUME_ERROR,
  STALE_IN_FLIGHT_TAKEOVER_MS,
  canClaimSharedOriginGroup,
  dueSources,
  formatInternalRetryError,
  internalRetryDelayMs,
} from "./schedule.ts";
import { reportUnreadYards, unreadCause, type UnreadYardsWebhook } from "./unread-yards.ts";
import {
  packCensusState,
  parsePackedCensusState,
  urgiisFingerprintJson,
} from "./urgiis-terminal-bridge.ts";
import {
  URGIIS_MAX_YARD_RETRIES_PER_DAY,
  URGIIS_SHARED_GROUP_DEFER_DELAY_MS,
  URGIIS_YARD_RETRY_DELAY_MS,
  canRetryUrgiisTenantFromDiagnostics,
  classifyUrgiisClosingDriftRetry,
  mergeUrgiisSingleTenantTerminalCursor,
  scheduleUrgiisYardRetries,
  selectUrgiisClosingDriftRetryTenants,
} from "./urgiis-yard-retry.ts";

const DAY = Schema.decodeUnknownSync(IngestionDay)("2026-12-31");
const DAY_START = Date.parse("2026-12-31T00:00:00.000Z");
const isString = Schema.is(Schema.String);

interface ExhaustedRecord {
  readonly day: string;
  readonly tenantCode: string;
  readonly runId: string | undefined;
  readonly pendingRetryTenants: readonly string[];
}

function createMemoryBucket(options?: { readonly failGetKey?: string }) {
  const objects = new Map<string, string>();

  const bucket: HandoffBucket = {
    get: (key) =>
      options?.failGetKey === key
        ? Effect.fail(new Error(`Simulated R2 read error for ${key}`))
        : Effect.sync(() => {
            const text = objects.get(key);

            return text === undefined ? null : { text: () => Effect.succeed(text) };
          }),
    put: (key, value) =>
      Effect.sync(() => {
        objects.set(key, isString(value) ? value : new TextDecoder().decode(value));

        return null;
      }),
    delete: (keys) =>
      Effect.sync(() => {
        for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
      }),
  };

  return { bucket, objects };
}

function memoryPassStorage(initial?: OperatorPassStatusSnapshot) {
  const store = new Map<string, OperatorPassStatusSnapshot>();

  if (initial !== undefined) store.set(OPERATOR_PASS_STATE_KEY, initial);
  let alarm: number | null = null;

  const storage: OperatorPassStorage = {
    get: (key) => Effect.succeed(store.get(key)),
    put: (key, value) =>
      Effect.sync(() => {
        store.set(key, value);
      }),
    getAlarm: () => Effect.succeed(alarm),
    setAlarm: (scheduledTime) =>
      Effect.sync(() => {
        alarm = scheduledTime;
      }),
  };

  return { storage, getAlarm: () => alarm };
}

describe("urgiis-yard-retry closing-drift classification", () => {
  test("selects BOTH added/removed/renamed directory drift and badge-count drift while rejecting ownership, supplier, 500-cap, Kernel, and validation blocks", () => {
    // Integration check with the crawler's REAL blocked-reason string for an
    // added model (like Tilghman's KIA/K5) that stays changing after round 1.
    const realAddedModelBlockedReason =
      "URG IIS closing graph drift (still changing after self-repair): Literal directory paths or labels changed; preserving prior inventory for hourly retry. Prior inventory is preserved; inspect the saved response or resume the last validated checkpoint.";

    expect(
      classifyUrgiisClosingDriftRetry({
        code: "tilghmans",
        disposition: "blocked",
        reason: realAddedModelBlockedReason,
      }),
    ).toBe("tilghmans");

    expect(
      classifyUrgiisClosingDriftRetry({
        code: "tilghmans",
        disposition: "blocked",
        reason:
          "URG IIS closing graph drift (still changing after self-repair): models badges changed by 40, above the tenant limit 36; preserving prior inventory for hourly retry.",
      }),
    ).toBe("tilghmans");

    // Non-retryable cases MUST return null (including ownership, supplier, 500-card cap, vanished-model live cars, Kernel refusals).
    for (const reason of [
      "Official yard ownership/address changed for tilghmans",
      "URG IIS closing graph drift: Official ownership claims changed; inspect the captures; prior inventory is preserved",
      "URG IIS closing graph drift: Official ownership claims, literal directory paths or labels changed",
      "The page declares supplier FOREIGN instead of NJ11",
      "IIS supplier identity changed: expected NJ11; observed ZZ99",
      "URG IIS closing graph drift: Growing model may cross the native 500-card boundary at /used-parts/FORD/F150",
      "URG IIS closing graph drift: Closing self-repair received an unexpected directory page",
      "vanished model /used-parts/FORD/FIESTA still serves 20 car(s); preserving prior inventory",
      "www.rstroud.com is not read again today: the Cloudflare check did not clear, after it already had one new browser today.",
      "Boat initial page blocked/timed out: HTTP 403",
      "az is not read again today: URG's daily Kernel cap of $0.90 is spent.",
      "tilghmans failed admission: below minimum inventory",
    ]) {
      expect(
        classifyUrgiisClosingDriftRetry({
          code: "stroud",
          disposition: "blocked",
          reason,
        }),
      ).toBeNull();
    }

    // Preserved (e.g. drop guard) is never retried.
    expect(
      classifyUrgiisClosingDriftRetry({
        code: "tilghmans",
        disposition: "preserved",
        reason: realAddedModelBlockedReason,
      }),
    ).toBeNull();
  });

  test("extracts deduplicated closing-drift tenants from run diagnostics for both directory and badge drift", () => {
    const diagnostics = JSON.stringify({
      version: 1,
      source: "urgiis",
      day: DAY,
      runId: "cf-urgiis-main",
      recordedAt: DAY_START + 7 * 3600_000,
      outcome: "published",
      yardIssues: [
        {
          code: "tilghmans",
          disposition: "blocked",
          reason:
            "URG IIS closing graph drift (still changing after self-repair): Literal directory paths or labels changed; preserving prior inventory for hourly retry.",
        },
        {
          code: "eagle",
          disposition: "blocked",
          reason:
            "URG IIS closing graph drift (still changing after self-repair): models badges changed by 40, above the tenant limit 36.",
        },
        {
          code: "stroud",
          disposition: "blocked",
          reason:
            "www.rstroud.com is not read again today: the Cloudflare check did not clear, after it already had one new browser today.",
        },
      ],
      warnings: [],
      errors: [],
    });

    expect(selectUrgiisClosingDriftRetryTenants(diagnostics)).toEqual(["tilghmans", "eagle"]);
  });

  test("unreadCause formats closing graph drift cleanly", () => {
    expect(
      unreadCause(
        "URG IIS closing graph drift (still changing after self-repair): Literal directory paths or labels changed.",
      ),
    ).toBe("inventory changed while reading");
  });
});

describe("IngestionPassRunner hourly URG per-yard retry progression", () => {
  test("dedupes per-yard retries, preserves attempt on checkpoint resume, spaces 3 retries by 1h, and reports exhaustion after attempt 3", async () => {
    let clockMs = DAY_START + 7 * 3600_000;
    const { storage, getAlarm } = memoryPassStorage();
    const ran: { tenant: string | undefined; attempt: number | undefined; at: number }[] = [];
    const exhausted: ExhaustedRecord[] = [];
    let call = 0;

    const coordinator = await Effect.runPromise(
      createOperatorPassCoordinator({
        storage,
        now: () => Effect.succeed(clockMs),
        runPass: (pass) =>
          Effect.sync(() => {
            call += 1;
            ran.push({
              tenant: pass.urgiisRetry?.tenantCode,
              attempt: pass.urgiisRetry?.attempt,
              at: clockMs,
            });

            if (call === 1) {
              return {
                status: "ok" as const,
                outcomes: [
                  {
                    source: "urgiis" as const,
                    runId: `retry-r${call}`,
                    status: "held" as const,
                    error: CHECKPOINT_RESUME_ERROR,
                  },
                ],
              };
            }

            return {
              status: "ok" as const,
              outcomes: [
                {
                  source: "urgiis" as const,
                  runId: `retry-r${call}`,
                  status: "rejected" as const,
                  error: "Source urgiis completed with zero accepted yards.",
                },
              ],
            };
          }),
        canRetryUrgiisTenant: () => Effect.succeed(true),
        onUrgiisRetryExhausted: (info) =>
          Effect.sync(() => {
            exhausted.push(info);
          }),
      }),
    );

    const firstEnqueue = await Effect.runPromise(
      coordinator.enqueue({
        day: DAY,
        sources: ["urgiis"],
        republish: true,
        urgiisRetry: { tenantCode: "tilghmans", attempt: 1 },
        notBefore: clockMs + URGIIS_YARD_RETRY_DELAY_MS,
      }),
    );

    expect(firstEnqueue.accepted).toBe(true);

    // Duplicate enqueue for the same (day, tenant) is idempotent.
    const dupEnqueue = await Effect.runPromise(
      coordinator.enqueue({
        day: DAY,
        sources: ["urgiis"],
        republish: true,
        urgiisRetry: { tenantCode: "tilghmans", attempt: 1 },
        notBefore: clockMs + URGIIS_YARD_RETRY_DELAY_MS,
      }),
    );

    expect(dupEnqueue.accepted).toBe(true);
    expect((await Effect.runPromise(coordinator.getStatus())).queued).toHaveLength(1);

    const nextAlarm = () => {
      const value = getAlarm();

      if (value === null) throw new Error("expected alarm to be scheduled");

      return value;
    };

    // Attempt 1 hits soft-deadline checkpoint resume -> re-queues attempt 1 after 15s.
    clockMs = nextAlarm();
    await Effect.runPromise(coordinator.alarm());
    expect(ran.at(-1)).toMatchObject({ tenant: "tilghmans", attempt: 1 });
    expect(exhausted).toHaveLength(0);
    expect(getAlarm()).toBe(clockMs + 15_000);

    // Attempt 1 finishes blocked -> schedules attempt 2 (+1h).
    clockMs = nextAlarm();
    await Effect.runPromise(coordinator.alarm());
    expect(ran.at(-1)).toMatchObject({ tenant: "tilghmans", attempt: 1 });
    expect(getAlarm()).toBe(clockMs + URGIIS_YARD_RETRY_DELAY_MS);

    // Attempt 2 (+1h) blocks -> schedules attempt 3 (+1h).
    clockMs = nextAlarm();
    await Effect.runPromise(coordinator.alarm());
    expect(ran.at(-1)).toMatchObject({ tenant: "tilghmans", attempt: 2 });
    expect(getAlarm()).toBe(clockMs + URGIIS_YARD_RETRY_DELAY_MS);

    // Attempt 3 (+1h) blocks -> max 3 retries reached -> stops & notifies exhaustion!
    clockMs = nextAlarm();
    await Effect.runPromise(coordinator.alarm());
    expect(ran.at(-1)).toMatchObject({
      tenant: "tilghmans",
      attempt: URGIIS_MAX_YARD_RETRIES_PER_DAY,
    });
    expect((await Effect.runPromise(coordinator.getStatus())).queued).toHaveLength(0);
    expect(exhausted).toEqual([
      { day: DAY, tenantCode: "tilghmans", runId: "retry-r4", pendingRetryTenants: [] },
    ]);
  });

  test("stops retrying immediately once a per-yard retry publishes cleanly", async () => {
    let clockMs = DAY_START + 8 * 3600_000;
    const { storage, getAlarm } = memoryPassStorage();
    const exhausted: unknown[] = [];

    const coordinator = await Effect.runPromise(
      createOperatorPassCoordinator({
        storage,
        now: () => Effect.succeed(clockMs),
        runPass: () =>
          Effect.succeed({
            status: "ok" as const,
            outcomes: [
              {
                source: "urgiis" as const,
                runId: "retry-ok",
                status: "published" as const,
                accepted: 3422,
                yards: 1,
              },
            ],
          }),
        onUrgiisRetryExhausted: (info) =>
          Effect.sync(() => {
            exhausted.push(info);
          }),
      }),
    );

    await Effect.runPromise(
      coordinator.enqueue({
        day: DAY,
        sources: ["urgiis"],
        republish: true,
        urgiisRetry: { tenantCode: "tilghmans", attempt: 1 },
        notBefore: clockMs + URGIIS_YARD_RETRY_DELAY_MS,
      }),
    );

    const alarmAt = getAlarm();

    if (alarmAt === null) throw new Error("expected alarm to be scheduled");

    clockMs = alarmAt;
    await Effect.runPromise(coordinator.alarm());

    expect((await Effect.runPromise(coordinator.getStatus())).queued).toHaveLength(0);
    expect(exhausted).toHaveLength(0);
  });

  test("P1-4: fires exhausted alert on pass throw, DO eviction recovery, 30-min busy large-slot drop, and midnight not_due", async () => {
    // 1. Pass throws on attempt 3 -> exhausted alert fires.
    {
      let clockMs = DAY_START + 10 * 3600_000;
      const { storage, getAlarm } = memoryPassStorage();
      const exhausted: ExhaustedRecord[] = [];

      const coordinator = await Effect.runPromise(
        createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: () => Effect.fail(new Error("Container RPC boom")),
          onUrgiisRetryExhausted: (info) =>
            Effect.sync(() => {
              exhausted.push(info);
            }),
        }),
      );

      await Effect.runPromise(
        coordinator.enqueue({
          day: DAY,
          sources: ["urgiis"],
          republish: true,
          urgiisRetry: { tenantCode: "tilghmans", attempt: URGIIS_MAX_YARD_RETRIES_PER_DAY },
          notBefore: clockMs,
        }),
      );

      const at = getAlarm();

      if (at === null) throw new Error("expected alarm");
      clockMs = at;
      await Effect.runPromise(coordinator.alarm());

      expect(exhausted).toEqual([
        { day: DAY, tenantCode: "tilghmans", runId: undefined, pendingRetryTenants: [] },
      ]);
    }

    // 2. DO eviction mid-run on attempt 3 -> alarm recovery fires exhausted alert (and attempt 1 requeues attempt 2).
    {
      const clockMs = DAY_START + 12 * 3600_000;
      const exhausted: ExhaustedRecord[] = [];

      const { storage } = memoryPassStorage({
        active: {
          passId: "op-evicted-3",
          status: "running",
          day: DAY,
          sources: ["urgiis"],
          republish: true,
          urgiisRetry: { tenantCode: "tilghmans", attempt: URGIIS_MAX_YARD_RETRIES_PER_DAY },
          enqueuedAt: clockMs - 60_000,
          startedAt: clockMs - 30_000,
        },
        queued: [],
        recent: [],
        drainUntil: null,
      });

      const coordinator = await Effect.runPromise(
        createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: () => Effect.succeed({ status: "ok" as const, outcomes: [] }),
          onUrgiisRetryExhausted: (info) =>
            Effect.sync(() => {
              exhausted.push(info);
            }),
        }),
      );

      await Effect.runPromise(coordinator.alarm());
      expect(exhausted).toEqual([
        { day: DAY, tenantCode: "tilghmans", runId: undefined, pendingRetryTenants: [] },
      ]);
    }

    // 3. 30-min busy large-slot drop -> routes into retry-or-exhausted and fires exhausted alert on attempt 3.
    {
      let clockMs = DAY_START + 14 * 3600_000;
      const exhausted: ExhaustedRecord[] = [];

      const { storage, getAlarm } = memoryPassStorage({
        active: null,
        queued: [
          {
            passId: "op-busy-slot",
            status: "waiting_large_slot",
            day: DAY,
            sources: ["urgiis"],
            republish: true,
            urgiisRetry: { tenantCode: "tilghmans", attempt: URGIIS_MAX_YARD_RETRIES_PER_DAY },
            enqueuedAt: clockMs - MAX_HELD_LARGE_SLOT_WAIT_MS,
            notBefore: clockMs,
            holdStartedAt: clockMs - MAX_HELD_LARGE_SLOT_WAIT_MS,
            holdUntil: clockMs,
            holdAttempts: 60,
          },
        ],
        recent: [],
        drainUntil: null,
      });

      const coordinator = await Effect.runPromise(
        createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: () =>
            Effect.succeed({
              status: "ok" as const,
              dueCount: 1,
              processedCount: 0,
              heldLargeSources: ["urgiis" as const],
              outcomes: [
                {
                  source: "urgiis" as const,
                  runId: "retry-busy",
                  status: "held" as const,
                  error: "Held: all large container slots busy",
                },
              ],
            }),
          onUrgiisRetryExhausted: (info) =>
            Effect.sync(() => {
              exhausted.push(info);
            }),
        }),
      );

      await Effect.runPromise(coordinator.alarm());
      expect(getAlarm()).toBeNull();
      expect(exhausted).toEqual([
        { day: DAY, tenantCode: "tilghmans", runId: "retry-busy", pendingRetryTenants: [] },
      ]);
    }

    // 4. Midnight rollover returning not_due -> stops retrying and fires exhausted alert immediately.
    {
      let clockMs = DAY_START + 24 * 3600_000 + 60_000; // Next UTC day (2027-01-01T00:01Z)
      const { storage, getAlarm } = memoryPassStorage();
      const exhausted: ExhaustedRecord[] = [];

      const coordinator = await Effect.runPromise(
        createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: () =>
            Effect.succeed({
              status: "ok" as const,
              outcomes: [
                {
                  source: "urgiis" as const,
                  runId: "retry-midnight-not-due",
                  status: "not_due" as const,
                },
              ],
            }),
          onUrgiisRetryExhausted: (info) =>
            Effect.sync(() => {
              exhausted.push(info);
            }),
        }),
      );

      await Effect.runPromise(
        coordinator.enqueue({
          day: DAY,
          sources: ["urgiis"],
          republish: true,
          urgiisRetry: { tenantCode: "tilghmans", attempt: 1 },
          notBefore: clockMs,
        }),
      );

      const at = getAlarm();

      if (at === null) throw new Error("expected alarm");
      clockMs = at;
      await Effect.runPromise(coordinator.alarm());

      expect((await Effect.runPromise(coordinator.getStatus())).queued).toHaveLength(0);
      expect(exhausted).toEqual([
        {
          day: DAY,
          tenantCode: "tilghmans",
          runId: "retry-midnight-not-due",
          pendingRetryTenants: [],
        },
      ]);
    }
  });

  test("P2-4: shared server group peer (pratt) running defers the SAME attempt by 5 minutes without consuming an hourly retry", async () => {
    // 1. Verify schedule.ts blocks urgiis when pratt is in-flight and flags shared-group deferral.
    const nowMs = DAY_START + 9 * 3600_000;

    const daysWithPrattRunning: readonly IngestionSourceDay[] = [
      {
        source: "pratt",
        day: DAY,
        attempts: 1,
        failedAttempts: 0,
        published: false,
        validationRejected: false,
        lastRunId: "cf-pratt-1",
        lastStartedAt: nowMs - 60_000,
        lastCompletedAt: null,
        lastError: null,
      },
      {
        source: "urgiis",
        day: DAY,
        attempts: 1,
        failedAttempts: 0,
        published: true,
        validationRejected: false,
        lastRunId: "cf-urgiis-main",
        lastStartedAt: DAY_START + 6 * 3600_000,
        lastCompletedAt: DAY_START + 7 * 3600_000,
        lastError: null,
      },
    ];

    const due = dueSources({
      days: daysWithPrattRunning,
      enabledSources: ["urgiis"],
      pausedSources: new Set(),
      nowMs,
      republish: true,
    });

    expect(due).toEqual([]);
    expect(canClaimSharedOriginGroup({ source: "urgiis", days: daysWithPrattRunning, nowMs })).toBe(
      false,
    );

    // 2. Verify PassRunner requeues the SAME attempt (attempt 1) after 5 min, then publishes cleanly.
    let clockMs = nowMs;
    const { storage, getAlarm } = memoryPassStorage();
    const seenAttempts: number[] = [];
    let call = 0;

    const coordinator = await Effect.runPromise(
      createOperatorPassCoordinator({
        storage,
        now: () => Effect.succeed(clockMs),
        runPass: (pass) =>
          Effect.sync(() => {
            call += 1;

            if (pass.urgiisRetry) seenAttempts.push(pass.urgiisRetry.attempt);

            if (call === 1) {
              return {
                status: "ok" as const,
                dueCount: 0,
                processedCount: 0,
                sharedGroupDeferred: true,
                outcomes: [],
              };
            }

            return {
              status: "ok" as const,
              outcomes: [
                {
                  source: "urgiis" as const,
                  runId: "retry-after-pratt",
                  status: "published" as const,
                  accepted: 3422,
                  yards: 1,
                },
              ],
            };
          }),
      }),
    );

    await Effect.runPromise(
      coordinator.enqueue({
        day: DAY,
        sources: ["urgiis"],
        republish: true,
        urgiisRetry: { tenantCode: "tilghmans", attempt: 1 },
        notBefore: clockMs,
      }),
    );

    await Effect.runPromise(coordinator.alarm());
    // Deferred by 5 min with SAME attempt 1!
    expect(getAlarm()).toBe(clockMs + URGIIS_SHARED_GROUP_DEFER_DELAY_MS);
    const queuedAfterDefer = (await Effect.runPromise(coordinator.getStatus())).queued;
    expect(queuedAfterDefer).toHaveLength(1);
    expect(queuedAfterDefer[0]?.urgiisRetry).toEqual({ tenantCode: "tilghmans", attempt: 1 });

    clockMs += URGIIS_SHARED_GROUP_DEFER_DELAY_MS;
    await Effect.runPromise(coordinator.alarm());
    expect(seenAttempts).toEqual([1, 1]);
    expect((await Effect.runPromise(coordinator.getStatus())).queued).toHaveLength(0);
  });
});

describe("mergeUrgiisSingleTenantTerminalCursor", () => {
  function seedMonolithicCursor(objects: Map<string, string>) {
    const eagleDoc = {
      code: "eagle",
      scope: "eagle-scope",
      acceptedAt: DAY_START + 6 * 3600_000,
      entries: [
        { kind: "owner", url: URGIIS_TENANTS.eagle.origin + "/", bytes: 10, identity: "e" },
      ],
    };

    const oldTil = {
      code: "tilghmans",
      scope: "til-scope",
      acceptedAt: DAY_START - 24 * 3600_000,
      entries: [
        { kind: "owner", url: "https://tilghmansautoparts.com/", bytes: 10, identity: "old" },
      ],
    };

    const monoCensus = { version: 1 as const, tenants: [eagleDoc, oldTil] };
    const monoStatePath = "terminal-checkpoint-state/v1/urgiis/main/mono.json.gz";
    const monoPacked = packCensusState(monoCensus);

    const monoCursorText = JSON.stringify({
      version: 1,
      source: "urgiis",
      day: DAY,
      runId: "main-run",
      publishedAt: DAY_START + 6 * 3600_000,
      checkpointStatePath: monoStatePath,
      terminalCursor: {
        stateHash: urgiisFingerprintJson(JSON.stringify(monoCensus)),
      },
    });

    objects.set(monoStatePath, monoPacked);
    objects.set("terminal-cursor/v1/urgiis.json", monoCursorText);

    const newTil = {
      code: "tilghmans",
      scope: "til-scope",
      acceptedAt: DAY_START + 8 * 3600_000,
      entries: [
        { kind: "owner", url: "https://tilghmansautoparts.com/", bytes: 12, identity: "new" },
      ],
    };

    const singleStatePath = "terminal-checkpoint-state/v1/urgiis/retry-1/single.json.gz";
    objects.set(singleStatePath, packCensusState({ version: 1, tenants: [newTil] }));

    return { eagleDoc, newTil, monoStatePath, monoPacked, monoCursorText, singleStatePath };
  }

  test("merges one retried tenant into the monolithic URG terminal cursor without clobbering sibling tenants", async () => {
    const { bucket, objects } = createMemoryBucket();
    const { eagleDoc, newTil, singleStatePath } = seedMonolithicCursor(objects);

    const ok = await Effect.runPromise(
      mergeUrgiisSingleTenantTerminalCursor({
        bucket,
        tenantCode: "tilghmans",
        day: DAY,
        record: {
          version: 1,
          source: "urgiis",
          day: DAY,
          runId: "retry-tilghmans-1",
          publishedAt: newTil.acceptedAt,
          checkpointStatePath: singleStatePath,
          terminalCursor: {},
        },
      }),
    );

    expect(ok).toBe(true);
    const savedRaw = objects.get("terminal-cursor/v1/urgiis.json");
    expect(savedRaw).toBeDefined();
    const savedCursor = JSON.parse(savedRaw ?? "{}");
    const mergedPacked = objects.get(savedCursor.checkpointStatePath);
    expect(mergedPacked).toBeDefined();

    const mergedCensus = parsePackedCensusState(
      mergedPacked ?? "",
      savedCursor.terminalCursor.stateHash,
    );

    expect(mergedCensus?.tenants.map((t) => [t.code, t.acceptedAt])).toEqual([
      ["eagle", eagleDoc.acceptedAt],
      ["tilghmans", newTil.acceptedAt],
    ]);
    // Superseded single-yard state blob is deleted after a successful merge.
    expect(objects.has(singleStatePath)).toBe(false);
    expect(objects.has(savedCursor.checkpointStatePath)).toBe(true);
  });

  test("P1-3: returns false and preserves existing monolithic cursor/state untouched on cursor read error, state read error, missing state, and bad hash", async () => {
    // 1. Cursor read error
    {
      const { bucket, objects } = createMemoryBucket({
        failGetKey: "terminal-cursor/v1/urgiis.json",
      });

      const { newTil, monoStatePath, monoPacked, monoCursorText, singleStatePath } =
        seedMonolithicCursor(objects);

      const ok = await Effect.runPromise(
        mergeUrgiisSingleTenantTerminalCursor({
          bucket,
          tenantCode: "tilghmans",
          day: DAY,
          record: {
            version: 1,
            source: "urgiis",
            day: DAY,
            runId: "retry-err-1",
            publishedAt: newTil.acceptedAt,
            checkpointStatePath: singleStatePath,
            terminalCursor: {},
          },
        }),
      );

      expect(ok).toBe(false);
      expect(objects.get("terminal-cursor/v1/urgiis.json")).toBe(monoCursorText);
      expect(objects.get(monoStatePath)).toBe(monoPacked);
      expect(objects.has(singleStatePath)).toBe(true);
    }

    // 2. State read error
    {
      const monoStatePath = "terminal-checkpoint-state/v1/urgiis/main/mono.json.gz";
      const { bucket, objects } = createMemoryBucket({ failGetKey: monoStatePath });

      const { newTil, monoPacked, monoCursorText, singleStatePath } = seedMonolithicCursor(objects);

      const ok = await Effect.runPromise(
        mergeUrgiisSingleTenantTerminalCursor({
          bucket,
          tenantCode: "tilghmans",
          day: DAY,
          record: {
            version: 1,
            source: "urgiis",
            day: DAY,
            runId: "retry-err-2",
            publishedAt: newTil.acceptedAt,
            checkpointStatePath: singleStatePath,
            terminalCursor: {},
          },
        }),
      );

      expect(ok).toBe(false);
      expect(objects.get("terminal-cursor/v1/urgiis.json")).toBe(monoCursorText);
      expect(objects.get(monoStatePath)).toBe(monoPacked);
      expect(objects.has(singleStatePath)).toBe(true);
    }

    // 3. Missing monolithic state blob
    {
      const { bucket, objects } = createMemoryBucket();

      const { newTil, monoStatePath, monoCursorText, singleStatePath } =
        seedMonolithicCursor(objects);

      objects.delete(monoStatePath);

      const ok = await Effect.runPromise(
        mergeUrgiisSingleTenantTerminalCursor({
          bucket,
          tenantCode: "tilghmans",
          day: DAY,
          record: {
            version: 1,
            source: "urgiis",
            day: DAY,
            runId: "retry-err-3",
            publishedAt: newTil.acceptedAt,
            checkpointStatePath: singleStatePath,
            terminalCursor: {},
          },
        }),
      );

      expect(ok).toBe(false);
      expect(objects.get("terminal-cursor/v1/urgiis.json")).toBe(monoCursorText);
    }

    // 4. Bad hash on existing monolithic state
    {
      const { bucket, objects } = createMemoryBucket();
      const { newTil, monoStatePath, monoPacked, singleStatePath } = seedMonolithicCursor(objects);

      const badHashCursor = JSON.stringify({
        version: 1,
        source: "urgiis",
        day: DAY,
        runId: "main-run",
        publishedAt: DAY_START + 6 * 3600_000,
        checkpointStatePath: monoStatePath,
        terminalCursor: { stateHash: "deadbeef" },
      });

      objects.set("terminal-cursor/v1/urgiis.json", badHashCursor);

      const ok = await Effect.runPromise(
        mergeUrgiisSingleTenantTerminalCursor({
          bucket,
          tenantCode: "tilghmans",
          day: DAY,
          record: {
            version: 1,
            source: "urgiis",
            day: DAY,
            runId: "retry-err-4",
            publishedAt: newTil.acceptedAt,
            checkpointStatePath: singleStatePath,
            terminalCursor: {},
          },
        }),
      );

      expect(ok).toBe(false);
      expect(objects.get("terminal-cursor/v1/urgiis.json")).toBe(badHashCursor);
      expect(objects.get(monoStatePath)).toBe(monoPacked);
    }
  });
});

const setupFullDb = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations(migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createSearch;
  yield* addPackedSearchCards;
  yield* addVehicleSpecFilters;
  yield* addYardLastSeenAt;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createReconciliations;
  yield* createCrawlerPublication;
  yield* createAcceptedCensusBaseline;
  yield* addPublicationClock;
  yield* createYardPageContexts;
  yield* createSearchVisibility;
  yield* createAuth;
  yield* createAlertPreferences;
  yield* createDefaultCountReceipt;
  yield* createAlertHandoff;
  yield* createAlertInbox;
  yield* createSourceCensus;
  yield* createNativeYardDirectory;
  yield* createSourcePause;
  yield* createVehicleObservation;
  yield* createIngestionSourceDay;
  yield* addIngestionSourceDayFailedAttempts;
  yield* createYardPoints;
  yield* verifyFromYardPoints;
  yield* createLiveModelCount;
  yield* allowSameDayOperatorRepublish;
});

const makeUrgiisYard = (tenantCode: "eagle" | "fitz"): CensusYard => {
  const y = URGIIS_TENANTS[tenantCode].yard;

  return {
    source: "urgiis",
    code: y.code,
    name: y.name,
    operator: y.operator,
    address: y.address,
    city: y.city,
    state: y.state,
    postalCode: y.postalCode,
    lat: y.lat,
    lng: y.lng,
    websiteUrl: y.websiteUrl,
    phone: y.phone,
    email: y.email,
  };
};

const makeUrgiisVehicles = (
  tenantCode: "eagle" | "fitz",
  count: number,
  vinPrefix: string,
): CensusVehicle[] => {
  const y = URGIIS_TENANTS[tenantCode].yard;

  return Array.from({ length: count }, (_, idx) => ({
    source: "urgiis" as const,
    year: 2020,
    make: "Ford",
    model: "Focus",
    vin: `${vinPrefix}${String(idx + 1).padStart(17 - vinPrefix.length, "0")}`,
    locationCode: y.code,
    locationName: y.name,
    locationCity: y.city,
    state: y.state,
    stateAbbr: y.state,
    lat: y.lat,
    lng: y.lng,
    color: "Blue",
    stockNumber: `ST${idx + 1}`,
    imageUrl: null,
    detailsUrl: null,
    partsUrl: null,
    pricesUrl: null,
    section: null,
    row: null,
    space: null,
    engine: null,
    trim: null,
    transmission: null,
    availableDate: "2026-12-30",
  }));
};

describe("P2-5 & P2-6: real wiring tests (scheduleUrgiisYardRetries, unread-yards fallback, scoped checkpoint, scoped Postgres publish)", () => {
  test("scheduleUrgiisYardRetries defers unread-yards alert for closing-drift yard and falls back to main diagnostics when retry fails without writing diagnostics", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE SCHEMA inventory`;
        yield* sql`CREATE TABLE inventory.crawl_publication (source text, yard text, day date, PRIMARY KEY(source,yard,day))`;
        yield* sql`CREATE TABLE inventory.vehicle (vin text PRIMARY KEY, source text, location_code text, missing_since_at bigint)`;

        // Yesterday: eagle, tilghmans, stroud all published. Today: only eagle published.
        for (const yard of ["eagle-martinsburg", "tilghmans", "stroud"]) {
          yield* sql`INSERT INTO inventory.crawl_publication VALUES ('urgiis', ${yard}, '2026-12-30'::date)`;
          yield* sql`INSERT INTO inventory.vehicle VALUES (${`VIN-${yard}`}, 'urgiis', ${yard}, NULL)`;
        }

        yield* sql`INSERT INTO inventory.crawl_publication VALUES ('urgiis', 'eagle-martinsburg', ${DAY}::date)`;

        const { bucket, objects } = createMemoryBucket();
        const nowMs = DAY_START + 7 * 3600_000;

        // Store main run diagnostics (both per-run and latest).
        yield* storeRunDiagnostics(bucket, {
          version: 1,
          source: "urgiis",
          day: DAY,
          runId: "cf-urgiis-main",
          recordedAt: nowMs,
          outcome: "published",
          yardIssues: [
            {
              code: "tilghmans",
              disposition: "blocked",
              reason:
                "URG IIS closing graph drift (still changing after self-repair): Literal directory paths or labels changed; preserving prior inventory for hourly retry.",
            },
            {
              code: "stroud",
              disposition: "blocked",
              reason:
                "www.rstroud.com is not read again today: the Cloudflare check did not clear.",
            },
          ],
          warnings: [],
          errors: [],
        });

        // Also verify storeRunDiagnostics with updateLatest: false does NOT overwrite latest.
        yield* storeRunDiagnostics(
          bucket,
          {
            version: 1,
            source: "urgiis",
            day: DAY,
            runId: "cf-urgiis-retry-1",
            recordedAt: nowMs + 3600_000,
            outcome: "rejected",
            yardIssues: [],
            warnings: [],
            errors: ["transient error"],
          },
          { updateLatest: false },
        );

        expect(objects.has(diagnosticsRunKey(DAY, "urgiis", "cf-urgiis-retry-1"))).toBe(true);
        expect(objects.get(diagnosticsLatestKey(DAY, "urgiis"))).toContain("cf-urgiis-main");

        // 1. Wire real scheduleUrgiisYardRetries to a real PassRunner coordinator.
        const { storage } = memoryPassStorage();

        const coordinator = yield* createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(nowMs),
          runPass: () => Effect.succeed({ status: "ok" as const, outcomes: [] }),
        });

        const skipYards = yield* scheduleUrgiisYardRetries({
          bucket,
          day: DAY,
          runId: "cf-urgiis-main",
          nowMs,
          enqueue: (req) => coordinator.enqueue(req),
        });

        expect([...skipYards]).toEqual(["tilghmans"]);
        const queued = (yield* coordinator.getStatus()).queued;
        expect(queued).toHaveLength(1);
        expect(queued[0]?.urgiisRetry).toEqual({ tenantCode: "tilghmans", attempt: 1 });

        // 2. Immediate unread-yards report skips tilghmans and reports stroud immediately.
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const sent: UnreadYardsWebhook["data"][] = [];

        yield* reportUnreadYards({
          source: "urgiis",
          day: DAY,
          runId: "cf-urgiis-main",
          skipYards,
          bucket,
          database: dbLayer,
          send: (input) =>
            Effect.sync(() => {
              sent.push(input.data);

              return true;
            }),
        });

        expect(sent).toHaveLength(1);
        expect(sent[0]?.unread.map((u) => u.yard)).toEqual(["stroud"]);

        // 3. After retries exhaust on a midnight not_due/throw (NO diagnostics written for retry-midnight),
        //    unread-yards falls back to the main run's diagnostics and reports tilghmans!
        yield* reportUnreadYards({
          source: "urgiis",
          day: DAY,
          runId: "retry-midnight-no-diag",
          bucket,
          database: dbLayer,
          send: (input) =>
            Effect.sync(() => {
              sent.push(input.data);

              return true;
            }),
        });

        expect(sent).toHaveLength(2);
        expect(sent[1]?.unread).toEqual([
          {
            yard: "tilghmans",
            lastRead: "2026-12-30",
            missed: 1,
            cause: "inventory changed while reading",
          },
        ]);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  });

  test("scoped checkpoint store isolates urgiis:fitz checkpoints from main urgiis checkpoints", async () => {
    const { bucket, objects } = createMemoryBucket();
    const scopedStore = createSourceProgressStore(bucket, "urgiis", "urgiis:fitz");

    const sampleCheckpoint = {
      version: 2 as const,
      source: "urgiis" as const,
      day: DAY,
      cursor: { phase: "opening" },
      pagesProcessed: 1,
      raw: 0,
      processed: 0,
      rejected: 0,
      reportedDuplicates: 0,
      yards: [],
      vehicles: [],
      observed: [],
      streamedParts: [],
      vinYards: [],
    };

    // Main checkpoint exists alongside scoped checkpoint.
    await Effect.runPromise(storeProgressCheckpoint(bucket, sampleCheckpoint));
    expect(await Effect.runPromise(scopedStore.save(sampleCheckpoint))).toBe(true);

    expect(objects.has(`progress/v2/${DAY}/urgiis.json`)).toBe(true);
    expect(objects.has(`progress/v2/${DAY}/urgiis:fitz.json`)).toBe(true);

    const loaded = await Effect.runPromise(scopedStore.load(DAY, "urgiis"));
    expect(loaded.status).toBe("found");

    // Clearing the scoped checkpoint leaves the main urgiis checkpoint untouched.
    await Effect.runPromise(scopedStore.clear(DAY, "urgiis"));
    expect(objects.has(`progress/v2/${DAY}/urgiis:fitz.json`)).toBe(false);
    expect(objects.has(`progress/v2/${DAY}/urgiis.json`)).toBe(true);
    expect((await Effect.runPromise(readProgressCheckpoint(bucket, DAY, "urgiis"))).status).toBe(
      "found",
    );
  });

  test("scoped Postgres publish updates ONLY the retried yard while leaving sibling yard cars/publications untouched, and rejects out-of-scope yards", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupFullDb;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
          VALUES(true, 1000, '[]'::jsonb, '[]'::jsonb, 'native')`;

        const clock = yield* TestClock.make();
        const nowMs = DAY_START + 8 * 3600_000;
        const today = DAY;
        yield* TestClock.setTime(nowMs).pipe(Effect.provideService(Clock.Clock, clock));

        const eagleYard = makeUrgiisYard("eagle");
        const fitzYard = makeUrgiisYard("fitz");
        const eagleVehicles = makeUrgiisVehicles("eagle", 490, "1EAGLE");
        const fitzOldVehicles = makeUrgiisVehicles("fitz", 190, "1FITZOLD");
        const fitzNewVehicles = makeUrgiisVehicles("fitz", 192, "1FITZNEW");

        // Seed yesterday baseline for urgiis so previousSourceCensus succeeds.
        yield* seedSourceCensusBaseline({
          source: "urgiis",
          runId: "seed-baseline",
          publishedAt: nowMs - 24 * 3600_000,
          accepted: eagleVehicles.length + fitzOldVehicles.length,
          sha256: "b".repeat(64),
          yards: [
            { code: eagleYard.code, accepted: eagleVehicles.length },
            { code: fitzYard.code, accepted: fitzOldVehicles.length },
          ],
        });

        const makeChunkResponse = (
          yards: readonly CensusYard[],
          vehicles: readonly CensusVehicle[],
        ): ChunkResponse => ({
          source: "urgiis",
          status: "complete",
          terminal: true,
          cursor: { phase: "complete" },
          pagesProcessed: 1,
          yards: [...yards],
          vehicles: [...vehicles],
          observedVins: vehicles.map((v) => ({
            vin: v.vin,
            locationCode: v.locationCode,
          })),
          raw: vehicles.length,
          processed: vehicles.length,
          rejected: 0,
          duplicateVehicles: 0,
          warnings: [],
          errors: [],
        });

        // Main pass on today published eagle cleanly (fitz was blocked for closing drift and omitted).
        const mainOutcome = yield* runSourceDailyIngestion({
          source: "urgiis",
          day: today,
          runId: "cf-urgiis-main",
          deadlineMs: nowMs + 600_000,
          runner: {
            runChunk: (_req: ChunkRequest) =>
              Effect.succeed(makeChunkResponse([eagleYard], eagleVehicles)),
          },
        }).pipe(Effect.provideService(Clock.Clock, clock));

        expect(mainOutcome.status).toBe("published");

        // Align PGlite's wall-clock committedAt with the deterministic TestClock so the
        // retry pass is never sensitive to real wall-clock time or UTC midnight.
        yield* sql`UPDATE inventory.source_census
          SET receipt = jsonb_set(receipt, '{committedAt}', to_jsonb(${nowMs + 1_000}::bigint))
          WHERE source = 'urgiis' AND day = ${today}::date`;

        // 1. P2-5: Scoped pass for fitz MUST REJECT if container returns eagle (out of scope)!
        const retry1Ms = nowMs + URGIIS_YARD_RETRY_DELAY_MS;
        yield* TestClock.setTime(retry1Ms).pipe(Effect.provideService(Clock.Clock, clock));

        const outOfScopeOutcome = yield* runSourceDailyIngestion({
          source: "urgiis",
          day: today,
          runId: "cf-urgiis-retry-fitz-rogue",
          deadlineMs: retry1Ms + 600_000,
          republish: true,
          urgiisTenantCode: "fitz",
          scopedYardCodes: tenantYardCodes("fitz"),
          runner: {
            runChunk: () =>
              Effect.succeed(makeChunkResponse([eagleYard], eagleVehicles.slice(0, 2))),
          },
        }).pipe(Effect.provideService(Clock.Clock, clock));

        expect(outOfScopeOutcome.status).toBe("rejected");

        if (outOfScopeOutcome.status === "rejected") {
          expect(outOfScopeOutcome.error).toContain("outside allowed scope");
        }

        // 2. P2-6: Real scoped publish for fitz updates ONLY fitz and leaves eagle's 490 cars & publication untouched!
        const retry2Ms = nowMs + 2 * URGIIS_YARD_RETRY_DELAY_MS;
        yield* TestClock.setTime(retry2Ms).pipe(Effect.provideService(Clock.Clock, clock));

        const scopedOutcome = yield* runSourceDailyIngestion({
          source: "urgiis",
          day: today,
          runId: "cf-urgiis-retry-fitz-ok",
          deadlineMs: retry2Ms + 600_000,
          republish: true,
          urgiisTenantCode: "fitz",
          scopedYardCodes: tenantYardCodes("fitz"),
          runner: {
            runChunk: (req: ChunkRequest) => {
              expect(req.urgiisTenantCode).toBe("fitz");

              return Effect.succeed(makeChunkResponse([fitzYard], fitzNewVehicles));
            },
          },
        }).pipe(Effect.provideService(Clock.Clock, clock));

        expect(scopedOutcome.status).toBe("published");

        // Eagle's 490 live cars are 100% untouched (still live, zero missing_since_at)!
        const eagleLive = yield* sql<{ readonly cnt: number }>`
          SELECT count(*)::int AS cnt FROM inventory.vehicle
          WHERE source = 'urgiis' AND location_code = ${eagleYard.code} AND missing_since_at IS NULL
        `;

        expect(eagleLive[0]?.cnt).toBe(eagleVehicles.length);

        // Fitz now has all 192 newly published live cars!
        const fitzLive = yield* sql<{ readonly cnt: number }>`
          SELECT count(*)::int AS cnt FROM inventory.vehicle
          WHERE source = 'urgiis' AND location_code = ${fitzYard.code} AND missing_since_at IS NULL
        `;

        expect(fitzLive[0]?.cnt).toBe(fitzNewVehicles.length);

        // Both eagle and fitz have today's crawl_publication!
        const pubs = yield* sql<{ readonly yard: string }>`
          SELECT yard FROM inventory.crawl_publication
          WHERE source = 'urgiis' AND day = ${today}::date
          ORDER BY yard
        `;

        expect(pubs.map((p) => p.yard)).toEqual([eagleYard.code, fitzYard.code].sort());
      }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
    );
  });

  test("regression (P2-A): exhausting one drifted yard while a second drifted yard is still queued alerts ONLY the exhausted yard", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE SCHEMA inventory`;
        yield* sql`CREATE TABLE inventory.crawl_publication (source text, yard text, day date, PRIMARY KEY(source,yard,day))`;
        yield* sql`CREATE TABLE inventory.vehicle (vin text PRIMARY KEY, source text, location_code text, missing_since_at bigint)`;

        for (const yard of ["eagle-martinsburg", "tilghmans", "stroud"]) {
          yield* sql`INSERT INTO inventory.crawl_publication VALUES ('urgiis', ${yard}, '2026-12-30'::date)`;
          yield* sql`INSERT INTO inventory.vehicle VALUES (${`VIN-${yard}`}, 'urgiis', ${yard}, NULL)`;
        }

        yield* sql`INSERT INTO inventory.crawl_publication VALUES ('urgiis', 'eagle-martinsburg', ${DAY}::date)`;

        const { bucket } = createMemoryBucket();
        let clockMs = DAY_START + 10 * 3600_000;

        yield* storeRunDiagnostics(bucket, {
          version: 1,
          source: "urgiis",
          day: DAY,
          runId: "cf-urgiis-main",
          recordedAt: DAY_START + 7 * 3600_000,
          outcome: "published",
          yardIssues: [
            {
              code: "tilghmans",
              disposition: "blocked",
              reason:
                "URG IIS closing graph drift (still changing after self-repair): Literal directory paths or labels changed; preserving prior inventory for hourly retry.",
            },
            {
              code: "stroud",
              disposition: "blocked",
              reason:
                "URG IIS closing graph drift (still changing after self-repair): models badges changed by 12, above the tenant limit 5; preserving prior inventory for hourly retry.",
            },
          ],
          warnings: [],
          errors: [],
        });

        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const sent: UnreadYardsWebhook["data"][] = [];
        const { storage } = memoryPassStorage();

        const coordinator = yield* createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: (pass) =>
            Effect.succeed({
              status: "ok" as const,
              outcomes: [
                {
                  source: "urgiis" as const,
                  runId: `retry-${pass.urgiisRetry?.tenantCode}-${pass.urgiisRetry?.attempt}`,
                  status: "rejected" as const,
                  error: "Source urgiis completed with zero accepted yards.",
                },
              ],
            }),
          onUrgiisRetryExhausted: ({ day, runId, pendingRetryTenants }) => {
            const skipYards = new Set(pendingRetryTenants.flatMap((code) => tenantYardCodes(code)));

            return reportUnreadYards({
              source: "urgiis",
              day,
              ...(runId !== undefined ? { runId } : undefined),
              ...(skipYards.size > 0 ? { skipYards } : undefined),
              bucket,
              database: dbLayer,
              send: (input) =>
                Effect.sync(() => {
                  sent.push(input.data);

                  return true;
                }),
            }).pipe(Effect.asVoid);
          },
        });

        // Enqueue tilghmans attempt 3 due now, and stroud attempt 3 due 1 hour later.
        yield* coordinator.enqueue({
          day: DAY,
          sources: ["urgiis"],
          republish: true,
          urgiisRetry: { tenantCode: "tilghmans", attempt: URGIIS_MAX_YARD_RETRIES_PER_DAY },
          notBefore: clockMs,
        });

        yield* coordinator.enqueue({
          day: DAY,
          sources: ["urgiis"],
          republish: true,
          urgiisRetry: { tenantCode: "stroud", attempt: URGIIS_MAX_YARD_RETRIES_PER_DAY },
          notBefore: clockMs + URGIIS_YARD_RETRY_DELAY_MS,
        });

        // tilghmans exhausts attempt 3 while stroud attempt 3 is still queued.
        yield* coordinator.alarm();

        expect(sent).toHaveLength(1);
        expect(sent[0]?.unread.map((u) => u.yard)).toEqual(["tilghmans"]);

        // Later, stroud exhausts attempt 3 with no remaining pending retries -> alerts ONLY stroud.
        clockMs += URGIIS_YARD_RETRY_DELAY_MS;
        yield* coordinator.alarm();

        expect(sent).toHaveLength(2);
        expect(sent[1]?.unread.map((u) => u.yard)).toEqual(["stroud"]);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  });

  test("regression (P2-B): canRetryUrgiisTenantFromDiagnostics falls back to main diagnostics when retry diagnostics has no yard issue (e.g. HTTP 503), but stops on non-retryable yard issue", async () => {
    const { bucket } = createMemoryBucket();
    let clockMs = DAY_START + 8 * 3600_000;

    // Main run blocked tilghmans for retryable closing drift.
    await Effect.runPromise(
      storeRunDiagnostics(bucket, {
        version: 1,
        source: "urgiis",
        day: DAY,
        runId: "cf-urgiis-main",
        recordedAt: DAY_START + 7 * 3600_000,
        outcome: "published",
        yardIssues: [
          {
            code: "tilghmans",
            disposition: "blocked",
            reason:
              "URG IIS closing graph drift (still changing after self-repair): Literal directory paths or labels changed; preserving prior inventory for hourly retry.",
          },
        ],
        warnings: [],
        errors: [],
      }),
    );

    // Retry attempt 1 writes its own diagnostics file with HTTP 503 and empty yardIssues.
    await Effect.runPromise(
      storeRunDiagnostics(
        bucket,
        {
          version: 1,
          source: "urgiis",
          day: DAY,
          runId: "cf-urgiis-retry-503",
          recordedAt: clockMs,
          outcome: "rejected",
          yardIssues: [],
          warnings: [],
          errors: ["HTTP 503 Service Unavailable"],
        },
        { updateLatest: false },
      ),
    );

    // Retry attempt 2 writes a non-retryable ownership-changed issue for tilghmans.
    await Effect.runPromise(
      storeRunDiagnostics(
        bucket,
        {
          version: 1,
          source: "urgiis",
          day: DAY,
          runId: "cf-urgiis-retry-ownership",
          recordedAt: clockMs + URGIIS_YARD_RETRY_DELAY_MS,
          outcome: "rejected",
          yardIssues: [
            {
              code: "tilghmans",
              disposition: "blocked",
              reason: "Official yard ownership/address changed for tilghmans",
            },
          ],
          warnings: [],
          errors: [],
        },
        { updateLatest: false },
      ),
    );

    // Direct helper checks: HTTP 503 with empty yardIssues falls back -> true;
    // missing file falls back -> true; non-retryable yard issue stops -> false.
    expect(
      await Effect.runPromise(
        canRetryUrgiisTenantFromDiagnostics({
          bucket,
          day: DAY,
          tenantCode: "tilghmans",
          runId: "cf-urgiis-retry-503",
        }),
      ),
    ).toBe(true);

    expect(
      await Effect.runPromise(
        canRetryUrgiisTenantFromDiagnostics({
          bucket,
          day: DAY,
          tenantCode: "tilghmans",
          runId: "cf-urgiis-retry-missing",
        }),
      ),
    ).toBe(true);

    expect(
      await Effect.runPromise(
        canRetryUrgiisTenantFromDiagnostics({
          bucket,
          day: DAY,
          tenantCode: "tilghmans",
          runId: "cf-urgiis-retry-ownership",
        }),
      ),
    ).toBe(false);

    // End-to-end through PassRunner: attempt 1 HTTP 503 keeps remaining hourly retry (queues attempt 2),
    // then attempt 2 ownership change stops immediately and notifies exhaustion.
    const { storage, getAlarm } = memoryPassStorage();
    const exhausted: { day: string; tenantCode: string; runId: string | undefined }[] = [];
    let call = 0;

    const coordinator = await Effect.runPromise(
      createOperatorPassCoordinator({
        storage,
        now: () => Effect.succeed(clockMs),
        runPass: () =>
          Effect.sync(() => {
            call += 1;

            return {
              status: "ok" as const,
              outcomes: [
                {
                  source: "urgiis" as const,
                  runId: call === 1 ? "cf-urgiis-retry-503" : "cf-urgiis-retry-ownership",
                  status: "rejected" as const,
                  error: call === 1 ? "HTTP 503 Service Unavailable" : "Ownership changed",
                },
              ],
            };
          }),
        canRetryUrgiisTenant: ({ day, tenantCode, runId }) =>
          canRetryUrgiisTenantFromDiagnostics({ bucket, day, tenantCode, runId }),
        onUrgiisRetryExhausted: ({ day, tenantCode, runId }) =>
          Effect.sync(() => {
            exhausted.push({ day, tenantCode, runId });
          }),
      }),
    );

    await Effect.runPromise(
      coordinator.enqueue({
        day: DAY,
        sources: ["urgiis"],
        republish: true,
        urgiisRetry: { tenantCode: "tilghmans", attempt: 1 },
        notBefore: clockMs,
      }),
    );

    await Effect.runPromise(coordinator.alarm());
    // Attempt 1 failed with HTTP 503 -> MUST NOT exhaust; attempt 2 is queued 1 hour later!
    expect(exhausted).toHaveLength(0);
    const queuedAfter503 = (await Effect.runPromise(coordinator.getStatus())).queued;
    expect(queuedAfter503).toHaveLength(1);
    expect(queuedAfter503[0]?.urgiisRetry).toEqual({ tenantCode: "tilghmans", attempt: 2 });
    expect(getAlarm()).toBe(clockMs + URGIIS_YARD_RETRY_DELAY_MS);

    // Attempt 2 hits non-retryable ownership change -> stops immediately and notifies exhaustion!
    clockMs += URGIIS_YARD_RETRY_DELAY_MS;
    await Effect.runPromise(coordinator.alarm());
    expect((await Effect.runPromise(coordinator.getStatus())).queued).toHaveLength(0);
    expect(exhausted).toEqual([
      { day: DAY, tenantCode: "tilghmans", runId: "cf-urgiis-retry-ownership" },
    ]);
  });
});

describe("operator POST /run single-yard urgiisTenantCode", () => {
  test("accepts valid single-yard URG republish, runs only that tenant without colliding with automated retries, continues across checkpoint resume, and never schedules extra hourly retries on failure", async () => {
    let clockMs = DAY_START + 9 * 3600_000;
    const { storage, getAlarm } = memoryPassStorage();

    const seenPasses: {
      readonly tenantCode: string | undefined;
      readonly retryTenant: string | undefined;
    }[] = [];

    const exhausted: ExhaustedRecord[] = [];
    let call = 0;

    const coordinator = await Effect.runPromise(
      createOperatorPassCoordinator({
        storage,
        now: () => Effect.succeed(clockMs),
        runPass: (pass) =>
          Effect.sync(() => {
            call += 1;
            seenPasses.push({
              tenantCode: pass.urgiisTenantCode,
              retryTenant: pass.urgiisRetry?.tenantCode,
            });

            if (call === 1) {
              return {
                status: "ok" as const,
                outcomes: [
                  {
                    source: "urgiis" as const,
                    runId: "op-tilghmans-chunk-1",
                    status: "held" as const,
                    error: CHECKPOINT_RESUME_ERROR,
                  },
                ],
              };
            }

            if (call === 2) {
              return {
                status: "ok" as const,
                outcomes: [
                  {
                    source: "urgiis" as const,
                    runId: "op-tilghmans-chunk-2",
                    status: "published" as const,
                    accepted: 3422,
                    yards: 1,
                  },
                ],
              };
            }

            return {
              status: "ok" as const,
              outcomes: [
                {
                  source: "urgiis" as const,
                  runId: "op-tilghmans-rejected",
                  status: "rejected" as const,
                  error: "Source urgiis completed with zero accepted yards.",
                },
              ],
            };
          }),
        canRetryUrgiisTenant: () => Effect.succeed(true),
        onUrgiisRetryExhausted: (info) =>
          Effect.sync(() => {
            exhausted.push(info);
          }),
      }),
    );

    // Pre-enqueue an automated hourly retry for tilghmans 1 hour from now.
    await Effect.runPromise(
      coordinator.enqueue({
        day: DAY,
        sources: ["urgiis"],
        republish: true,
        urgiisRetry: { tenantCode: "tilghmans", attempt: 1 },
        notBefore: clockMs + URGIIS_YARD_RETRY_DELAY_MS,
      }),
    );

    const decoded = Schema.decodeUnknownSync(RunRequest)({
      sources: ["urgiis"],
      republish: true,
      urgiisTenantCode: "tilghmans",
    });

    const dispatch: OperatorRunDispatch = {
      isConfigured: true,
      enabledSources: ["urgiis", "pyp"],
      enqueue: (request) => coordinator.enqueue(request),
      isSourcePublishedToday: () => Effect.succeed(true),
    };

    const response = await Effect.runPromise(handleOperatorRunRequest(decoded, DAY, dispatch));
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({
      status: "queued",
      day: DAY,
      sources: ["urgiis"],
      republish: true,
      urgiisTenantCode: "tilghmans",
      queuePosition: 1,
    });

    // Operator pass is ready immediately and does not get swallowed by the 1h automated retry.
    expect(getAlarm()).toBe(clockMs);
    const queuedBeforeRun = (await Effect.runPromise(coordinator.getStatus())).queued;
    expect(queuedBeforeRun).toHaveLength(2);
    expect(queuedBeforeRun[1]?.urgiisTenantCode).toBe("tilghmans");
    expect(queuedBeforeRun[1]?.urgiisRetry).toBeUndefined();

    // Chunk 1 hits soft-deadline checkpoint resume -> requeues operator pass after 15s.
    await Effect.runPromise(coordinator.alarm());
    expect(seenPasses.at(-1)).toEqual({ tenantCode: "tilghmans", retryTenant: undefined });
    expect(getAlarm()).toBe(clockMs + 15_000);

    // Chunk 2 publishes cleanly; automated retry remains untouched in queue.
    clockMs += 15_000;
    await Effect.runPromise(coordinator.alarm());
    expect(seenPasses.at(-1)).toEqual({ tenantCode: "tilghmans", retryTenant: undefined });
    expect(exhausted).toHaveLength(0);
    const afterPublish = (await Effect.runPromise(coordinator.getStatus())).queued;
    expect(afterPublish).toHaveLength(1);
    expect(afterPublish[0]?.urgiisRetry).toEqual({ tenantCode: "tilghmans", attempt: 1 });

    // A rejected operator single-yard run stops without scheduling extra hourly retries or exhaustion alerts.
    const secondResponse = await Effect.runPromise(
      handleOperatorRunRequest(decoded, DAY, dispatch),
    );

    expect(secondResponse.status).toBe(202);

    await Effect.runPromise(coordinator.alarm());
    expect(seenPasses.at(-1)).toEqual({ tenantCode: "tilghmans", retryTenant: undefined });
    expect(exhausted).toHaveLength(0);
    const afterReject = (await Effect.runPromise(coordinator.getStatus())).queued;
    expect(afterReject).toHaveLength(1);
    expect(afterReject[0]?.urgiisRetry).toEqual({ tenantCode: "tilghmans", attempt: 1 });
  });

  test("refuses operator single-yard URG republish with HTTP 409 when today's full URG crawl has not published yet", async () => {
    const enqueued: unknown[] = [];

    const payload = Schema.decodeUnknownSync(RunRequest)({
      sources: ["urgiis"],
      republish: true,
      urgiisTenantCode: "tilghmans",
    });

    const unpublishedResponse = await Effect.runPromise(
      handleOperatorRunRequest(payload, DAY, {
        isConfigured: true,
        enabledSources: ["urgiis", "pyp"],
        enqueue: (request) =>
          Effect.sync(() => {
            enqueued.push(request);

            return {
              accepted: true as const,
              queuePosition: 0,
              pass: {
                passId: "unexpected",
                status: "queued" as const,
                day: request.day,
                republish: request.republish,
                enqueuedAt: DAY_START,
              },
            };
          }),
        isSourcePublishedToday: () => Effect.succeed(false),
      }),
    );

    expect(unpublishedResponse.status).toBe(409);
    expect(unpublishedResponse.body).toEqual({
      error: `Single-yard URG republish for "tilghmans" requires today's (${DAY}) full urgiis crawl to have published first.`,
    });

    // Missing predicate also fails closed with HTTP 409.
    const omittedCheckResponse = await Effect.runPromise(
      handleOperatorRunRequest(payload, DAY, {
        isConfigured: true,
        enabledSources: ["urgiis", "pyp"],
        enqueue: (request) =>
          Effect.sync(() => {
            enqueued.push(request);

            return {
              accepted: true as const,
              queuePosition: 0,
              pass: {
                passId: "unexpected",
                status: "queued" as const,
                day: request.day,
                republish: request.republish,
                enqueuedAt: DAY_START,
              },
            };
          }),
      }),
    );

    expect(omittedCheckResponse.status).toBe(409);
    expect(enqueued).toHaveLength(0);
  });

  test("rejects unknown/misspelled keys and invalid urgiisTenantCode combinations with specific HTTP 400 errors", async () => {
    const enqueued: unknown[] = [];

    const dispatch: OperatorRunDispatch = {
      isConfigured: true,
      enabledSources: ["urgiis", "pyp"],
      enqueue: (request) =>
        Effect.sync(() => {
          enqueued.push(request);

          return {
            accepted: true as const,
            queuePosition: 0,
            pass: {
              passId: "unexpected",
              status: "queued" as const,
              day: request.day,
              republish: request.republish,
              enqueuedAt: DAY_START,
            },
          };
        }),
      isSourcePublishedToday: () => Effect.succeed(true),
    };

    // P2-1 & P3: Misspelled / unknown keys must fail strict decoding instead of starting a full 19-yard republish.
    const misspelledCases: ReadonlyArray<{
      readonly raw: unknown;
      readonly expectedError: string;
    }> = [
      {
        raw: { sources: ["urgiis"], republish: true, urgiisTenantcode: "tilghmans" },
        expectedError: 'Unknown property "urgiisTenantcode" in run request payload.',
      },
      {
        raw: { tenantCode: "tilghmans" },
        expectedError: 'Unknown property "tenantCode" in run request payload.',
      },
      {
        raw: { sources: ["urgiis"], republish: true, urgiisTenantCode: "not-a-real-urg-yard" },
        expectedError: "Invalid urgiisTenantCode: expected a known URG tenant code.",
      },
    ];

    for (const { raw, expectedError } of misspelledCases) {
      const decoded = decodeRunRequest(raw);
      expect(Result.isFailure(decoded)).toBe(true);

      if (Result.isFailure(decoded)) {
        expect(decoded.failure).toBe(expectedError);
      }
    }

    const invalidCases: ReadonlyArray<{
      readonly payload: typeof RunRequest.Type;
      readonly expectedError: string;
    }> = [
      {
        payload: { sources: ["pyp"], republish: true, urgiisTenantCode: "tilghmans" },
        expectedError: 'urgiisTenantCode requires sources: ["urgiis"].',
      },
      {
        payload: { sources: ["urgiis", "pyp"], republish: true, urgiisTenantCode: "tilghmans" },
        expectedError: 'urgiisTenantCode requires sources: ["urgiis"].',
      },
      {
        payload: { sources: ["urgiis"], republish: false, urgiisTenantCode: "tilghmans" },
        expectedError: "urgiisTenantCode requires republish: true.",
      },
      {
        payload: { sources: ["urgiis"], urgiisTenantCode: "tilghmans" },
        expectedError: "urgiisTenantCode requires republish: true.",
      },
      {
        payload: { republish: true, urgiisTenantCode: "tilghmans" },
        expectedError: 'urgiisTenantCode requires sources: ["urgiis"].',
      },
      {
        payload: {
          sources: ["urgiis"],
          runners: ["aero"],
          republish: true,
          urgiisTenantCode: "tilghmans",
        },
        expectedError: "urgiisTenantCode cannot be combined with runners.",
      },
    ];

    for (const { payload, expectedError } of invalidCases) {
      const decoded = decodeRunRequest(payload);
      expect(Result.isFailure(decoded)).toBe(true);

      if (Result.isFailure(decoded)) {
        expect(decoded.failure).toBe(expectedError);
      }

      const response = await Effect.runPromise(handleOperatorRunRequest(payload, DAY, dispatch));
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: expectedError });
    }

    expect(enqueued).toHaveLength(0);
  });

  test("P1 DB guard: scoped run on untouched or checkpoint-held day refuses without touching day row (both publishable and rejected inputs), and rejected scoped run on published day preserves published state", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupFullDb;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
          VALUES(true, 1000, '[]'::jsonb, '[]'::jsonb, 'native')`;

        const clock = yield* TestClock.make();
        const nowMs = DAY_START + 8 * 3600_000;
        const today = DAY;
        yield* TestClock.setTime(nowMs).pipe(Effect.provideService(Clock.Clock, clock));

        const eagleYard = makeUrgiisYard("eagle");
        const fitzYard = makeUrgiisYard("fitz");
        const eagleVehicles = makeUrgiisVehicles("eagle", 490, "1P1EAG");
        const fitzVehicles = makeUrgiisVehicles("fitz", 190, "1P1FTZ");

        yield* seedSourceCensusBaseline({
          source: "urgiis",
          runId: "seed-p1-baseline",
          publishedAt: nowMs - 24 * 3600_000,
          accepted: eagleVehicles.length + fitzVehicles.length,
          sha256: "c".repeat(64),
          yards: [
            { code: eagleYard.code, accepted: eagleVehicles.length },
            { code: fitzYard.code, accepted: fitzVehicles.length },
          ],
        });

        const makeChunkResponse = (
          yards: readonly CensusYard[],
          vehicles: readonly CensusVehicle[],
        ): ChunkResponse => ({
          source: "urgiis",
          status: "complete",
          terminal: true,
          cursor: { phase: "complete" },
          pagesProcessed: 1,
          yards: [...yards],
          vehicles: [...vehicles],
          observedVins: vehicles.map((v) => ({
            vin: v.vin,
            locationCode: v.locationCode,
          })),
          raw: vehicles.length,
          processed: vehicles.length,
          rejected: 0,
          duplicateVehicles: 0,
          warnings: [],
          errors: [],
        });

        let chunkCalls = 0;

        // 1. Untouched day: both publishable and rejected scoped runs return not_due, run 0 chunks, write 0 rows.
        const untouchedPublishAttempt = yield* runSourceDailyIngestion({
          source: "urgiis",
          day: today,
          runId: "cf-urgiis-scoped-untouched-pub",
          deadlineMs: nowMs + 600_000,
          republish: true,
          urgiisTenantCode: "fitz",
          scopedYardCodes: tenantYardCodes("fitz"),
          runner: {
            runChunk: () => {
              chunkCalls += 1;

              return Effect.succeed(makeChunkResponse([fitzYard], fitzVehicles));
            },
          },
        }).pipe(Effect.provideService(Clock.Clock, clock));

        const untouchedRejectAttempt = yield* runSourceDailyIngestion({
          source: "urgiis",
          day: today,
          runId: "cf-urgiis-scoped-untouched-rej",
          deadlineMs: nowMs + 600_000,
          republish: true,
          urgiisTenantCode: "fitz",
          scopedYardCodes: tenantYardCodes("fitz"),
          runner: {
            runChunk: () => {
              chunkCalls += 1;

              return Effect.succeed(makeChunkResponse([eagleYard], eagleVehicles.slice(0, 2)));
            },
          },
        }).pipe(Effect.provideService(Clock.Clock, clock));

        expect(untouchedPublishAttempt.status).toBe("not_due");
        expect(untouchedRejectAttempt.status).toBe("not_due");
        expect(chunkCalls).toBe(0);

        const rowsAfterUntouched = yield* listSourceDays(today);
        expect(rowsAfterUntouched).toEqual([]);
        expect(
          dueSources({
            days: rowsAfterUntouched,
            enabledSources: ["urgiis"],
            pausedSources: new Set(),
            nowMs: nowMs + 1_000,
          }),
        ).toEqual(["urgiis"]);

        // 2. Checkpoint-held day (published = false): both publishable and rejected scoped runs refuse cleanly.
        const mainHeldClaim = yield* recordAttemptStart({
          source: "urgiis",
          day: today,
          runId: "cf-urgiis-main-chunk-1",
          startedAt: nowMs + 5_000,
        });

        expect(mainHeldClaim?.attempts).toBe(1);

        yield* recordAttemptStop({
          source: "urgiis",
          day: today,
          runId: "cf-urgiis-main-chunk-1",
          completedAt: nowMs + 10_000,
          validationRejected: false,
          error: CHECKPOINT_RESUME_ERROR,
        });

        const heldMs = nowMs + 60_000;
        yield* TestClock.setTime(heldMs).pipe(Effect.provideService(Clock.Clock, clock));

        const heldPublishAttempt = yield* runSourceDailyIngestion({
          source: "urgiis",
          day: today,
          runId: "cf-urgiis-scoped-held-pub",
          deadlineMs: heldMs + 600_000,
          republish: true,
          urgiisTenantCode: "fitz",
          scopedYardCodes: tenantYardCodes("fitz"),
          runner: {
            runChunk: () => {
              chunkCalls += 1;

              return Effect.succeed(makeChunkResponse([fitzYard], fitzVehicles));
            },
          },
        }).pipe(Effect.provideService(Clock.Clock, clock));

        const heldRejectAttempt = yield* runSourceDailyIngestion({
          source: "urgiis",
          day: today,
          runId: "cf-urgiis-scoped-held-rej",
          deadlineMs: heldMs + 600_000,
          republish: true,
          urgiisTenantCode: "fitz",
          scopedYardCodes: tenantYardCodes("fitz"),
          runner: {
            runChunk: () => {
              chunkCalls += 1;

              return Effect.succeed(makeChunkResponse([eagleYard], eagleVehicles.slice(0, 2)));
            },
          },
        }).pipe(Effect.provideService(Clock.Clock, clock));

        expect(heldPublishAttempt.status).toBe("not_due");
        expect(heldRejectAttempt.status).toBe("not_due");
        expect(chunkCalls).toBe(0);

        const rowsAfterHeld = yield* listSourceDays(today);
        expect(rowsAfterHeld).toHaveLength(1);
        expect(rowsAfterHeld[0]).toMatchObject({
          source: "urgiis",
          attempts: 1,
          published: false,
          validationRejected: false,
          lastRunId: "cf-urgiis-main-chunk-1",
          lastError: CHECKPOINT_RESUME_ERROR,
        });

        expect(
          dueSources({
            days: rowsAfterHeld,
            enabledSources: ["urgiis"],
            pausedSources: new Set(),
            nowMs: heldMs + 1_000,
          }),
        ).toEqual(["urgiis"]);

        // 3. Full URG pass now completes and publishes eagle; a subsequent rejected scoped run
        //    for fitz MUST NOT flip published to false, set validation_rejected, or alter published receipt/publications.
        const mainPublishMs = heldMs + 30_000;
        yield* TestClock.setTime(mainPublishMs).pipe(Effect.provideService(Clock.Clock, clock));

        const mainOutcome = yield* runSourceDailyIngestion({
          source: "urgiis",
          day: today,
          runId: "cf-urgiis-main-chunk-2",
          deadlineMs: mainPublishMs + 600_000,
          runner: {
            runChunk: () => Effect.succeed(makeChunkResponse([eagleYard], eagleVehicles)),
          },
        }).pipe(Effect.provideService(Clock.Clock, clock));

        expect(mainOutcome.status).toBe("published");

        const committedAtBefore = mainPublishMs + 1_000;
        yield* sql`UPDATE inventory.source_census
          SET receipt = jsonb_set(receipt, '{committedAt}', to_jsonb(${committedAtBefore}::bigint))
          WHERE source = 'urgiis' AND day = ${today}::date`;

        const scopedRejectMs = mainPublishMs + 120_000;
        yield* TestClock.setTime(scopedRejectMs).pipe(Effect.provideService(Clock.Clock, clock));

        const scopedRejectOutcome = yield* runSourceDailyIngestion({
          source: "urgiis",
          day: today,
          runId: "cf-urgiis-scoped-reject-after-pub",
          deadlineMs: scopedRejectMs + 600_000,
          republish: true,
          urgiisTenantCode: "fitz",
          scopedYardCodes: tenantYardCodes("fitz"),
          runner: {
            runChunk: () =>
              Effect.succeed(makeChunkResponse([eagleYard], eagleVehicles.slice(0, 2))),
          },
        }).pipe(Effect.provideService(Clock.Clock, clock));

        expect(scopedRejectOutcome.status).toBe("rejected");

        const rowsAfterPublishedReject = yield* listSourceDays(today);
        expect(rowsAfterPublishedReject[0]).toMatchObject({
          source: "urgiis",
          published: true,
          validationRejected: false,
          lastRunId: "cf-urgiis-scoped-reject-after-pub",
        });

        // Day-level published receipt and committedAt are intact.
        const receiptRows = yield* sql<{ readonly committedAt: string }>`
          SELECT receipt->>'committedAt' AS "committedAt"
          FROM inventory.source_census
          WHERE source = 'urgiis' AND day = ${today}::date AND receipt IS NOT NULL
        `;

        expect(receiptRows).toEqual([{ committedAt: String(committedAtBefore) }]);

        // Regular cron dueSources still treats urgiis as published for today.
        expect(
          dueSources({
            days: rowsAfterPublishedReject,
            enabledSources: ["urgiis"],
            pausedSources: new Set(),
            nowMs: scopedRejectMs + 10_000,
          }),
        ).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
    );
  });

  test("P2-2: incomplete operator scoped runs (in-flight busy/not_due, eviction, thrown error, held HTTP 503 internal retry) requeue with bounded retries and record clear failure on exhaustion without colliding with automated retries", async () => {
    // A. In-flight busy / processedCount: 0 requeues up to MAX_OPERATOR_URGIIS_SCOPED_RETRIES then records status: "failed" (never completed with processedCount: 0).
    {
      let clockMs = DAY_START + 10 * 3600_000;
      const { storage, getAlarm } = memoryPassStorage();
      const exhausted: ExhaustedRecord[] = [];
      let calls = 0;

      const coordinator = await Effect.runPromise(
        createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: (pass) =>
            Effect.sync(() => {
              calls += 1;
              expect(pass.urgiisTenantCode).toBe("tilghmans");
              expect(pass.urgiisRetry).toBeUndefined();

              return {
                status: "ok" as const,
                dueCount: 0,
                processedCount: 0,
                outcomes: [],
              };
            }),
          onUrgiisRetryExhausted: (info) =>
            Effect.sync(() => {
              exhausted.push(info);
            }),
        }),
      );

      // Automated hourly retry in queue for same tenant must stay untouched.
      await Effect.runPromise(
        coordinator.enqueue({
          day: DAY,
          sources: ["urgiis"],
          republish: true,
          urgiisRetry: { tenantCode: "tilghmans", attempt: 1 },
          notBefore: clockMs + URGIIS_YARD_RETRY_DELAY_MS,
        }),
      );

      await Effect.runPromise(
        coordinator.enqueue({
          day: DAY,
          sources: ["urgiis"],
          republish: true,
          urgiisTenantCode: "tilghmans",
        }),
      );

      for (let retry = 1; retry <= MAX_OPERATOR_URGIIS_SCOPED_RETRIES; retry += 1) {
        await Effect.runPromise(coordinator.alarm());
        const status = await Effect.runPromise(coordinator.getStatus());
        expect(status.recent).toHaveLength(0);
        const opQueued = status.queued.find((q) => q.urgiisTenantCode === "tilghmans");
        expect(opQueued?.scopedRetryAttempt).toBe(retry);
        expect(opQueued?.notBefore).toBe(clockMs + OPERATOR_URGIIS_SCOPED_RETRY_DELAY_MS);
        expect(getAlarm()).toBe(clockMs + OPERATOR_URGIIS_SCOPED_RETRY_DELAY_MS);
        clockMs += OPERATOR_URGIIS_SCOPED_RETRY_DELAY_MS;
      }

      // Final attempt exhausts retries -> recorded as status: "failed", never silently completed.
      await Effect.runPromise(coordinator.alarm());
      expect(calls).toBe(MAX_OPERATOR_URGIIS_SCOPED_RETRIES + 1);
      const finalStatus = await Effect.runPromise(coordinator.getStatus());
      expect(finalStatus.recent[0]).toMatchObject({
        status: "failed",
        urgiisTenantCode: "tilghmans",
      });

      if (finalStatus.recent[0]?.status === "failed") {
        expect(finalStatus.recent[0].error).toContain("did not execute");
      }

      expect(finalStatus.queued).toHaveLength(1);
      expect(finalStatus.queued[0]?.urgiisRetry).toEqual({ tenantCode: "tilghmans", attempt: 1 });
      expect(exhausted).toHaveLength(0);
    }

    // B. Held HTTP 503 internal retry requeues with internal retry backoff and succeeds on recovery, or fails on exhaustion.
    {
      let clockMs = DAY_START + 11 * 3600_000;
      const { storage, getAlarm } = memoryPassStorage();
      let calls = 0;

      const coordinator = await Effect.runPromise(
        createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: (pass) =>
            Effect.sync(() => {
              calls += 1;
              expect(pass.urgiisTenantCode).toBe("fitz");

              if (calls <= 2) {
                return {
                  status: "ok" as const,
                  dueCount: 1,
                  processedCount: 1,
                  outcomes: [
                    {
                      source: "urgiis" as const,
                      runId: `op-fitz-503-${calls}`,
                      status: "held" as const,
                      error: formatInternalRetryError(
                        "Container returned HTTP 503: Service Unavailable",
                        calls,
                      ),
                    },
                  ],
                };
              }

              return {
                status: "ok" as const,
                dueCount: 1,
                processedCount: 1,
                outcomes: [
                  {
                    source: "urgiis" as const,
                    runId: "op-fitz-ok",
                    status: "published" as const,
                    accepted: 192,
                    yards: 1,
                  },
                ],
              };
            }),
        }),
      );

      await Effect.runPromise(
        coordinator.enqueue({
          day: DAY,
          sources: ["urgiis"],
          republish: true,
          urgiisTenantCode: "fitz",
        }),
      );

      await Effect.runPromise(coordinator.alarm());
      expect(getAlarm()).toBe(clockMs + internalRetryDelayMs(1));
      clockMs += internalRetryDelayMs(1);

      await Effect.runPromise(coordinator.alarm());
      expect(getAlarm()).toBe(clockMs + internalRetryDelayMs(2));
      clockMs += internalRetryDelayMs(2);

      await Effect.runPromise(coordinator.alarm());
      expect(calls).toBe(3);
      const status = await Effect.runPromise(coordinator.getStatus());
      expect(status.queued).toHaveLength(0);
      expect(status.recent[0]).toMatchObject({
        status: "completed",
        urgiisTenantCode: "fitz",
      });
    }

    // C. Eviction mid-pass records interrupted and requeues within retry cap without firing exhaustion alerts.
    {
      let clockMs = DAY_START + 12 * 3600_000;
      const startedAt = clockMs - 30_000;
      const expectedNotBefore = startedAt + STALE_IN_FLIGHT_TAKEOVER_MS;
      const { storage, getAlarm } = memoryPassStorage();
      const exhausted: ExhaustedRecord[] = [];
      let ranAfterEviction = 0;

      await Effect.runPromise(
        storage.put(OPERATOR_PASS_STATE_KEY, {
          active: {
            passId: "op-evicted-1",
            status: "running",
            day: DAY,
            sources: ["urgiis"],
            republish: true,
            urgiisTenantCode: "tilghmans",
            enqueuedAt: clockMs - 60_000,
            startedAt,
          },
          queued: [],
          recent: [],
          drainUntil: null,
        }),
      );

      const coordinator = await Effect.runPromise(
        createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: (pass) =>
            Effect.sync(() => {
              ranAfterEviction += 1;
              expect(pass.urgiisTenantCode).toBe("tilghmans");
              expect(pass.scopedRetryAttempt).toBe(1);

              return {
                status: "ok" as const,
                dueCount: 1,
                processedCount: 1,
                outcomes: [
                  {
                    source: "urgiis" as const,
                    runId: "op-recovered-1",
                    status: "published" as const,
                    accepted: 100,
                    yards: 1,
                  },
                ],
              };
            }),
          onUrgiisRetryExhausted: (info) =>
            Effect.sync(() => {
              exhausted.push(info);
            }),
        }),
      );

      await Effect.runPromise(coordinator.alarm());
      const afterInterrupt = await Effect.runPromise(coordinator.getStatus());
      expect(afterInterrupt.recent[0]).toMatchObject({
        passId: "op-evicted-1",
        status: "interrupted",
        urgiisTenantCode: "tilghmans",
      });
      expect(afterInterrupt.queued).toHaveLength(1);
      expect(afterInterrupt.queued[0]).toMatchObject({
        urgiisTenantCode: "tilghmans",
        scopedRetryAttempt: 1,
        resumedFromPassId: "op-evicted-1",
        notBefore: expectedNotBefore,
      });
      expect(getAlarm()).toBe(expectedNotBefore);

      clockMs = expectedNotBefore;
      await Effect.runPromise(coordinator.alarm());
      expect(ranAfterEviction).toBe(1);
      expect(exhausted).toHaveLength(0);
    }

    // D. Thrown error requeues with bounded retry limit and stops cleanly once exhausted.
    {
      let clockMs = DAY_START + 13 * 3600_000;
      const { storage } = memoryPassStorage();
      let calls = 0;

      const coordinator = await Effect.runPromise(
        createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: (pass) =>
            Effect.suspend(() => {
              calls += 1;
              expect(pass.urgiisTenantCode).toBe("tilghmans");

              return Effect.fail(new Error(`Simulated boom ${calls}`));
            }),
        }),
      );

      await Effect.runPromise(
        coordinator.enqueue({
          day: DAY,
          sources: ["urgiis"],
          republish: true,
          urgiisTenantCode: "tilghmans",
        }),
      );

      for (let i = 0; i <= MAX_OPERATOR_URGIIS_SCOPED_RETRIES; i += 1) {
        await Effect.runPromise(coordinator.alarm());
        clockMs += OPERATOR_URGIIS_SCOPED_RETRY_DELAY_MS;
      }

      expect(calls).toBe(MAX_OPERATOR_URGIIS_SCOPED_RETRIES + 1);
      const status = await Effect.runPromise(coordinator.getStatus());
      expect(status.queued).toHaveLength(0);
      expect(status.recent[0]).toMatchObject({
        status: "failed",
        urgiisTenantCode: "tilghmans",
      });
    }
  });

  test("P2-3: passes urgiisTenantCode from operator queue through buildOperatorPassInput and runDuePass into the crawl call, and blocks when unpublished", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupFullDb;
        const sql = yield* SqlClient.SqlClient;
        const sharedDb = Layer.succeed(SqlClient.SqlClient, sql);
        yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
          VALUES(true, 1000, '[]'::jsonb, '[]'::jsonb, 'native')`;

        const clock = yield* TestClock.make();
        let clockMs = DAY_START + 9 * 3600_000;
        yield* TestClock.setTime(clockMs).pipe(Effect.provideService(Clock.Clock, clock));

        const capturedCalls: Array<{
          readonly source: string;
          readonly runId: string;
          readonly urgiisTenantCode: string | undefined;
          readonly scopedYardCodes: readonly string[] | undefined;
          readonly hasOnPublished: boolean;
          readonly hasOnProviderStatus: boolean;
          readonly hasOnTerminalFailure: boolean;
        }> = [];

        const progressScopes: string[] = [];

        const envLayer = ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            INGESTION_CONTAINER_SECRET: "test-secret",
            INGESTION_ENABLED_SOURCES: "urgiis,pyp",
          }),
        );

        const executeQueuedPass = (pass: Parameters<typeof buildOperatorPassInput>[0]) => {
          const passInput = buildOperatorPassInput(pass);

          return runDuePass(
            passInput,
            sharedDb,
            () => Effect.succeed({ status: 200, text: "{}" }),
            () => Effect.succeed({ status: 200, text: "{}" }),
            () => Effect.void,
            () => Effect.void,
            () => Effect.void,
            () => Effect.succeed(true),
            () => Effect.succeed({ status: "missing" }),
            () => ({
              load: () => Effect.succeed({ status: "missing" }),
              save: () => Effect.succeed(true),
              clear: () => Effect.void,
            }),
            {
              load: () => Effect.succeed({ status: "missing" }),
              save: () => Effect.void,
            },
            {
              load: () => Effect.succeed({ status: "found", entries: [] }),
              merge: () => Effect.void,
              reserve: () => Effect.void,
            },
            {
              load: () => Effect.succeed([]),
              merge: () => Effect.void,
            },
            {
              load: () => Effect.succeed({ status: "found", entries: {} }),
              merge: () => Effect.void,
            },
            {
              load: () => Effect.succeed({}),
              save: () => Effect.void,
            },
            () => Effect.succeed({}),
            () => Effect.void,
            () => Effect.succeed(false),
            {
              saveCensus: publishSourceCensus,
              progressStoreForScope: (_source, scope) => {
                progressScopes.push(scope);

                return {
                  load: () => Effect.succeed({ status: "missing" }),
                  save: () => Effect.succeed(true),
                  clear: () => Effect.void,
                };
              },
              runSource: (runParams) =>
                Effect.sync(() => {
                  capturedCalls.push({
                    source: runParams.source,
                    runId: runParams.runId,
                    urgiisTenantCode: runParams.urgiisTenantCode,
                    scopedYardCodes: runParams.scopedYardCodes,
                    hasOnPublished: runParams.onPublished !== undefined,
                    hasOnProviderStatus: runParams.onProviderStatus !== undefined,
                    hasOnTerminalFailure: runParams.onTerminalFailure !== undefined,
                  });

                  return {
                    source: runParams.source,
                    day: runParams.day,
                    runId: runParams.runId,
                    status: "published",
                    accepted: 120,
                    observed: 120,
                    yards: 1,
                  } satisfies SourceRunOutcome;
                }),
            },
          ).pipe(
            Effect.provide(envLayer),
            Effect.provideService(Clock.Clock, clock),
            Effect.map(summarizePassResult),
          );
        };

        // 1. Before today's full URG crawl publishes, runDuePass refuses to run scoped pass.
        const unpublishedPassResult = yield* executeQueuedPass({
          day: DAY,
          republish: true,
          sources: ["urgiis"],
          urgiisTenantCode: "tilghmans",
        });

        expect(unpublishedPassResult.dueCount).toBe(0);
        expect(unpublishedPassResult.processedCount).toBe(0);
        expect(capturedCalls).toHaveLength(0);

        // 2. Once today's full URG crawl is published, enqueue via POST /run handler and execute via coordinator alarm.
        yield* recordAttemptStart({
          source: "urgiis",
          day: DAY,
          runId: "cf-urgiis-main-published",
          startedAt: clockMs - 60_000,
        });
        yield* recordAttemptPublished({
          source: "urgiis",
          day: DAY,
          runId: "cf-urgiis-main-published",
          completedAt: clockMs - 30_000,
        });

        const { storage } = memoryPassStorage();

        const coordinator = yield* createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: (pass) => executeQueuedPass(pass),
        });

        const decoded = decodeRunRequest({
          sources: ["urgiis"],
          republish: true,
          urgiisTenantCode: "tilghmans",
        });

        expect(Result.isSuccess(decoded)).toBe(true);

        if (Result.isFailure(decoded)) return;

        const httpRes = yield* handleOperatorRunRequest(decoded.success, DAY, {
          isConfigured: true,
          enabledSources: ["urgiis", "pyp"],
          enqueue: (request) => coordinator.enqueue(request),
          isSourcePublishedToday: (source, day) =>
            listSourceDays(day).pipe(
              Effect.provide(sharedDb),
              Effect.map((rows) => rows.some((row) => row.source === source && row.published)),
            ),
        });

        expect(httpRes.status).toBe(202);

        yield* coordinator.alarm();

        expect(capturedCalls).toHaveLength(1);
        expect(capturedCalls[0]).toEqual({
          source: "urgiis",
          runId: expect.stringContaining("-retry-tilghmans"),
          urgiisTenantCode: "tilghmans",
          scopedYardCodes: tenantYardCodes("tilghmans"),
          hasOnPublished: false,
          hasOnProviderStatus: false,
          hasOnTerminalFailure: false,
        });
        expect(progressScopes).toEqual(["urgiis:tilghmans"]);
      }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
    );
  });

  test("P2-3: preserves urgiisTenantCode across drain requeue, large-slot follow-up, and shared-group deferral", async () => {
    // 1. Drain requeue preserves urgiisTenantCode.
    {
      let clockMs = DAY_START + 14 * 3600_000;
      const { storage, getAlarm } = memoryPassStorage();
      const seenTenants: Array<string | undefined> = [];
      let calls = 0;

      const coordinator = await Effect.runPromise(
        createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: (pass) =>
            Effect.sync(() => {
              calls += 1;
              seenTenants.push(pass.urgiisTenantCode);

              if (calls === 1) {
                return {
                  status: "ok" as const,
                  dueCount: 1,
                  processedCount: 1,
                  drained: true,
                  outcomes: [
                    {
                      source: "urgiis" as const,
                      runId: "op-tilghmans-drained",
                      status: "held" as const,
                      error: CHECKPOINT_RESUME_ERROR,
                    },
                  ],
                };
              }

              return {
                status: "ok" as const,
                dueCount: 1,
                processedCount: 1,
                outcomes: [
                  {
                    source: "urgiis" as const,
                    runId: "op-tilghmans-after-drain",
                    status: "published" as const,
                    accepted: 200,
                    yards: 1,
                  },
                ],
              };
            }),
        }),
      );

      await Effect.runPromise(
        coordinator.enqueue({
          day: DAY,
          sources: ["urgiis"],
          republish: true,
          urgiisTenantCode: "tilghmans",
        }),
      );

      await Effect.runPromise(coordinator.alarm());
      const afterDrain = await Effect.runPromise(coordinator.getStatus());
      expect(afterDrain.queued).toHaveLength(1);
      expect(afterDrain.queued[0]).toMatchObject({
        sources: ["urgiis"],
        republish: true,
        urgiisTenantCode: "tilghmans",
      });
      expect(getAlarm()).toBe(clockMs + CHECKPOINT_RESUME_DELAY_MS);

      clockMs += CHECKPOINT_RESUME_DELAY_MS;
      await Effect.runPromise(coordinator.alarm());
      expect(seenTenants).toEqual(["tilghmans", "tilghmans"]);
      expect((await Effect.runPromise(coordinator.getStatus())).queued).toHaveLength(0);
    }

    // 2. Large-slot follow-up preserves urgiisTenantCode (both waiting_large_slot with processedCount: 0 and follow-up with processedCount > 0).
    {
      let clockMs = DAY_START + 15 * 3600_000;
      const { storage, getAlarm } = memoryPassStorage();
      const seenTenants: Array<string | undefined> = [];
      let calls = 0;

      const coordinator = await Effect.runPromise(
        createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: (pass) =>
            Effect.sync(() => {
              calls += 1;
              seenTenants.push(pass.urgiisTenantCode);

              if (calls === 1) {
                return {
                  status: "ok" as const,
                  dueCount: 1,
                  processedCount: 0,
                  heldLargeSources: ["urgiis" as const],
                  outcomes: [
                    {
                      source: "urgiis" as const,
                      runId: "op-fitz-held-slot-1",
                      status: "held" as const,
                      error: "Held: all 2 large container slots are busy.",
                    },
                  ],
                };
              }

              if (calls === 2) {
                return {
                  status: "ok" as const,
                  dueCount: 2,
                  processedCount: 1,
                  heldLargeSources: ["urgiis" as const],
                  outcomes: [
                    {
                      source: "urgiis" as const,
                      runId: "op-fitz-held-slot-2",
                      status: "held" as const,
                      error: "Held: all 2 large container slots are busy.",
                    },
                  ],
                };
              }

              return {
                status: "ok" as const,
                dueCount: 1,
                processedCount: 1,
                outcomes: [
                  {
                    source: "urgiis" as const,
                    runId: "op-fitz-slot-free",
                    status: "published" as const,
                    accepted: 192,
                    yards: 1,
                  },
                ],
              };
            }),
        }),
      );

      await Effect.runPromise(
        coordinator.enqueue({
          day: DAY,
          sources: ["urgiis"],
          republish: true,
          urgiisTenantCode: "fitz",
        }),
      );

      // First run: processedCount === 0 -> waiting_large_slot keeps urgiisTenantCode.
      await Effect.runPromise(coordinator.alarm());
      const afterWait = await Effect.runPromise(coordinator.getStatus());
      expect(afterWait.queued[0]).toMatchObject({
        status: "waiting_large_slot",
        sources: ["urgiis"],
        urgiisTenantCode: "fitz",
      });
      expect(getAlarm()).toBe(clockMs + HELD_LARGE_SLOT_RETRY_DELAY_MS);

      // Second run: processedCount > 0 -> follow-up waiting_large_slot keeps urgiisTenantCode.
      clockMs += HELD_LARGE_SLOT_RETRY_DELAY_MS;
      await Effect.runPromise(coordinator.alarm());
      const afterFollowUp = await Effect.runPromise(coordinator.getStatus());
      expect(afterFollowUp.queued[0]).toMatchObject({
        status: "waiting_large_slot",
        sources: ["urgiis"],
        urgiisTenantCode: "fitz",
      });

      // Third run: slot frees -> publishes with urgiisTenantCode intact.
      clockMs += HELD_LARGE_SLOT_RETRY_DELAY_MS;
      await Effect.runPromise(coordinator.alarm());
      expect(seenTenants).toEqual(["fitz", "fitz", "fitz"]);
      expect((await Effect.runPromise(coordinator.getStatus())).queued).toHaveLength(0);
    }

    // 3. Shared-group deferral requeues urgiisTenantCode after 5m without false completed entry, then publishes.
    {
      let clockMs = DAY_START + 16 * 3600_000;
      const { storage, getAlarm } = memoryPassStorage();
      const seenTenants: Array<string | undefined> = [];
      let calls = 0;

      const coordinator = await Effect.runPromise(
        createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: (pass) =>
            Effect.sync(() => {
              calls += 1;
              seenTenants.push(pass.urgiisTenantCode);

              if (calls === 1) {
                return {
                  status: "ok" as const,
                  dueCount: 0,
                  processedCount: 0,
                  sharedGroupDeferred: true,
                  outcomes: [],
                };
              }

              return {
                status: "ok" as const,
                dueCount: 1,
                processedCount: 1,
                outcomes: [
                  {
                    source: "urgiis" as const,
                    runId: "op-tilghmans-after-defer",
                    status: "published" as const,
                    accepted: 3422,
                    yards: 1,
                  },
                ],
              };
            }),
        }),
      );

      await Effect.runPromise(
        coordinator.enqueue({
          day: DAY,
          sources: ["urgiis"],
          republish: true,
          urgiisTenantCode: "tilghmans",
        }),
      );

      await Effect.runPromise(coordinator.alarm());
      const afterDefer = await Effect.runPromise(coordinator.getStatus());
      expect(afterDefer.recent).toHaveLength(0);
      expect(afterDefer.queued).toHaveLength(1);
      expect(afterDefer.queued[0]).toMatchObject({
        sources: ["urgiis"],
        republish: true,
        urgiisTenantCode: "tilghmans",
        notBefore: clockMs + URGIIS_SHARED_GROUP_DEFER_DELAY_MS,
      });
      expect(getAlarm()).toBe(clockMs + URGIIS_SHARED_GROUP_DEFER_DELAY_MS);

      clockMs += URGIIS_SHARED_GROUP_DEFER_DELAY_MS;
      await Effect.runPromise(coordinator.alarm());
      expect(seenTenants).toEqual(["tilghmans", "tilghmans"]);
      const finalStatus = await Effect.runPromise(coordinator.getStatus());
      expect(finalStatus.queued).toHaveLength(0);
      expect(finalStatus.recent[0]).toMatchObject({
        status: "completed",
        urgiisTenantCode: "tilghmans",
      });
    }
  });

  test("eviction recovery waits until stale in-flight takeover before retrying against real dueSources and publishes cleanly", async () => {
    for (const evictedAfterMs of [60_000, 5 * 60_000]) {
      const startedAt = DAY_START + 17 * 3600_000;
      let clockMs = startedAt + evictedAfterMs;
      const expectedNotBefore = startedAt + STALE_IN_FLIGHT_TAKEOVER_MS;
      const { storage, getAlarm } = memoryPassStorage();
      let publishAttempts = 0;

      const inFlightPublishedRow: IngestionSourceDay = {
        source: "urgiis",
        day: DAY,
        attempts: 2,
        failedAttempts: 0,
        published: true,
        validationRejected: false,
        lastRunId: "cf-urgiis-op-evicted",
        lastStartedAt: startedAt,
        lastCompletedAt: null,
        lastError: null,
      };

      let days: readonly IngestionSourceDay[] = [inFlightPublishedRow];

      // Confirm that a naive 2-minute retry would hit the still-fresh in-flight row and return no due sources.
      expect(
        dueSources({
          days,
          enabledSources: ["urgiis"],
          pausedSources: new Set(),
          nowMs: clockMs + OPERATOR_URGIIS_SCOPED_RETRY_DELAY_MS,
          republish: true,
          requirePublished: true,
        }),
      ).toEqual([]);

      await Effect.runPromise(
        storage.put(OPERATOR_PASS_STATE_KEY, {
          active: {
            passId: `op-evicted-at-${evictedAfterMs}`,
            status: "running",
            day: DAY,
            sources: ["urgiis"],
            republish: true,
            urgiisTenantCode: "tilghmans",
            enqueuedAt: startedAt - 5_000,
            startedAt,
          },
          queued: [],
          recent: [],
          drainUntil: null,
        }),
      );

      const coordinator = await Effect.runPromise(
        createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: (pass) =>
            Effect.sync(() => {
              const due = dueSources({
                days,
                enabledSources: ["urgiis"],
                pausedSources: new Set(),
                nowMs: clockMs,
                republish: pass.republish,
                requirePublished: pass.urgiisTenantCode !== undefined,
              });

              if (due.length === 0) {
                return {
                  status: "ok" as const,
                  dueCount: 0,
                  processedCount: 0,
                  outcomes: [],
                };
              }

              publishAttempts += 1;
              days = [
                {
                  ...inFlightPublishedRow,
                  attempts: inFlightPublishedRow.attempts + 1,
                  lastRunId: "cf-urgiis-op-recovered",
                  lastStartedAt: clockMs,
                  lastCompletedAt: clockMs,
                },
              ];

              return {
                status: "ok" as const,
                dueCount: due.length,
                processedCount: due.length,
                outcomes: [
                  {
                    source: "urgiis" as const,
                    runId: "cf-urgiis-op-recovered",
                    status: "published" as const,
                    accepted: 3422,
                    yards: 1,
                  },
                ],
              };
            }),
        }),
      );

      // Alarm after eviction records interruption and delays retry until stale lease takeover.
      await Effect.runPromise(coordinator.alarm());
      expect(publishAttempts).toBe(0);

      const afterEviction = await Effect.runPromise(coordinator.getStatus());
      expect(afterEviction.recent[0]).toMatchObject({
        passId: `op-evicted-at-${evictedAfterMs}`,
        status: "interrupted",
        urgiisTenantCode: "tilghmans",
      });
      expect(afterEviction.queued).toHaveLength(1);
      expect(afterEviction.queued[0]).toMatchObject({
        urgiisTenantCode: "tilghmans",
        scopedRetryAttempt: 1,
        notBefore: expectedNotBefore,
      });
      expect(getAlarm()).toBe(expectedNotBefore);

      // At startedAt + STALE_IN_FLIGHT_TAKEOVER_MS, dueSources reclaims the stale lease and the retry publishes on attempt 1.
      clockMs = expectedNotBefore;
      await Effect.runPromise(coordinator.alarm());
      expect(publishAttempts).toBe(1);

      const finalStatus = await Effect.runPromise(coordinator.getStatus());
      expect(finalStatus.queued).toHaveLength(0);
      expect(finalStatus.recent[0]).toMatchObject({
        status: "completed",
        urgiisTenantCode: "tilghmans",
        result: {
          status: "ok",
          dueCount: 1,
          processedCount: 1,
          outcomes: [
            {
              source: "urgiis",
              runId: "cf-urgiis-op-recovered",
              status: "published",
              accepted: 3422,
              yards: 1,
            },
          ],
        },
      });
    }

    // When evicted after the stale takeover window already elapsed, keep the minimum 2-minute retry backoff.
    {
      const startedAt = DAY_START + 18 * 3600_000;
      const clockMs = startedAt + STALE_IN_FLIGHT_TAKEOVER_MS + 60_000;
      const expectedNotBefore = clockMs + OPERATOR_URGIIS_SCOPED_RETRY_DELAY_MS;
      const { storage, getAlarm } = memoryPassStorage();

      await Effect.runPromise(
        storage.put(OPERATOR_PASS_STATE_KEY, {
          active: {
            passId: "op-evicted-after-stale",
            status: "running",
            day: DAY,
            sources: ["urgiis"],
            republish: true,
            urgiisTenantCode: "tilghmans",
            enqueuedAt: startedAt - 5_000,
            startedAt,
          },
          queued: [],
          recent: [],
          drainUntil: null,
        }),
      );

      const coordinator = await Effect.runPromise(
        createOperatorPassCoordinator({
          storage,
          now: () => Effect.succeed(clockMs),
          runPass: () => Effect.succeed({ status: "ok" as const, outcomes: [] }),
        }),
      );

      await Effect.runPromise(coordinator.alarm());
      const afterEviction = await Effect.runPromise(coordinator.getStatus());
      expect(afterEviction.queued[0]?.notBefore).toBe(expectedNotBefore);
      expect(getAlarm()).toBe(expectedNotBefore);
    }
  });
});
