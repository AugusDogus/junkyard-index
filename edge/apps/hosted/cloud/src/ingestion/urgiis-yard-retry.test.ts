import { describe, expect, test } from "bun:test";
import { URGIIS_TENANTS } from "@junkyard-index/crawlers/urgiis-tenant";
import { Effect, Schema } from "effect";
import type { HandoffBucket } from "./handoff-store.ts";
import {
  createOperatorPassCoordinator,
  type OperatorPassStatusSnapshot,
  type OperatorPassStorage,
} from "./pass-runner.ts";
import { CHECKPOINT_RESUME_ERROR } from "./schedule.ts";
import { unreadCause } from "./unread-yards.ts";
import {
  packCensusState,
  parsePackedCensusState,
  urgiisFingerprintJson,
} from "./urgiis-terminal-bridge.ts";
import {
  URGIIS_MAX_YARD_RETRIES_PER_DAY,
  URGIIS_YARD_RETRY_DELAY_MS,
  classifyUrgiisClosingDriftRetry,
  mergeUrgiisSingleTenantTerminalCursor,
  selectUrgiisClosingDriftRetryTenants,
} from "./urgiis-yard-retry.ts";

const DAY = "2026-12-31";
const DAY_START = Date.parse("2026-12-31T00:00:00.000Z");
const isString = Schema.is(Schema.String);

describe("urgiis-yard-retry closing-drift classification", () => {
  test("selects only unsettled closing-drift blocks and rejects ownership, supplier, 500-cap, Kernel, and validation blocks", () => {
    expect(
      classifyUrgiisClosingDriftRetry({
        code: "tilghmans",
        disposition: "blocked",
        reason:
          "URG IIS closing graph drift (still changing after self-repair): models badges changed by 40, above the tenant limit 36.",
      }),
    ).toBe("tilghmans");

    // Non-retryable cases MUST return null (including Kernel refusals, handled separately).
    for (const reason of [
      "Official yard ownership/address changed for tilghmans",
      "URG IIS closing graph drift: Official ownership claims, literal directory paths or labels changed",
      "The page declares supplier FOREIGN instead of NJ11",
      "URG IIS closing graph drift: Growing model may cross the native 500-card boundary at /used-parts/FORD/F150",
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
        reason: "closing graph drift",
      }),
    ).toBeNull();
  });

  test("extracts deduplicated closing-drift tenants from run diagnostics", () => {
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
            "URG IIS closing graph drift (still changing after self-repair): models badges changed by 40.",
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

    expect(selectUrgiisClosingDriftRetryTenants(diagnostics)).toEqual(["tilghmans"]);
  });

  test("unreadCause formats closing graph drift cleanly", () => {
    expect(
      unreadCause(
        "URG IIS closing graph drift (still changing after self-repair): models badges changed by 40.",
      ),
    ).toBe("inventory changed while reading");
  });
});

describe("IngestionPassRunner hourly URG per-yard retry progression", () => {
  function memoryStorage() {
    const store = new Map<string, OperatorPassStatusSnapshot>();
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

  test("dedupes per-yard retries, preserves attempt on checkpoint resume, spaces 3 retries by 1h, and reports exhaustion after attempt 3", async () => {
    let clockMs = DAY_START + 7 * 3600_000;
    const { storage, getAlarm } = memoryStorage();
    const ran: { tenant: string | undefined; attempt: number | undefined; at: number }[] = [];
    const exhausted: { day: string; tenantCode: string; runId: string | undefined }[] = [];
    let call = 0;

    const coordinator = await Effect.runPromise(
      createOperatorPassCoordinator({
        storage,
        now: () => Effect.succeed(clockMs),
        runPass: (pass) =>
          Effect.sync(() => {
            call += 1;
            ran.push({
              tenant: pass.urgiisTenantCode,
              attempt: pass.urgiisRetryAttempt,
              at: clockMs,
            });

            // First execution of attempt 1 hits soft-deadline checkpoint resume!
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

            // All 3 full attempts remain unsettled (rejected with zero accepted yards).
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
        urgiisTenantCode: "tilghmans",
        urgiisRetryAttempt: 1,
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
        urgiisTenantCode: "tilghmans",
        urgiisRetryAttempt: 1,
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

    // Advance 1 hour -> attempt 1 hits soft-deadline checkpoint resume -> re-queues attempt 1 after 15s.
    clockMs = nextAlarm();
    await Effect.runPromise(coordinator.alarm());
    expect(ran.at(-1)).toMatchObject({ tenant: "tilghmans", attempt: 1 });
    expect(exhausted).toHaveLength(0);
    expect(getAlarm()).toBe(clockMs + 15_000);

    // Advance 15s -> attempt 1 finishes blocked -> schedules attempt 2 (+1h).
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
    expect(exhausted).toEqual([{ day: DAY, tenantCode: "tilghmans", runId: "retry-r4" }]);
  });

  test("stops retrying immediately once a per-yard retry publishes cleanly", async () => {
    let clockMs = DAY_START + 8 * 3600_000;
    const { storage, getAlarm } = memoryStorage();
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
        urgiisTenantCode: "tilghmans",
        urgiisRetryAttempt: 1,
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
});

describe("mergeUrgiisSingleTenantTerminalCursor", () => {
  test("merges one retried tenant into the monolithic URG terminal cursor without clobbering sibling tenants", async () => {
    const objects = new Map<string, string>();

    const bucket: HandoffBucket = {
      get: (key) =>
        Effect.sync(() => {
          const text = objects.get(key);

          return text === undefined ? null : { text: () => Effect.succeed(text) };
        }),
      put: (key, value) =>
        Effect.sync(() => {
          objects.set(key, isString(value) ? value : new TextDecoder().decode(value));

          return null;
        }),
    };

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
    objects.set(monoStatePath, packCensusState(monoCensus));
    objects.set(
      "terminal-cursor/v1/urgiis.json",
      JSON.stringify({
        version: 1,
        source: "urgiis",
        day: DAY,
        runId: "main-run",
        publishedAt: DAY_START + 6 * 3600_000,
        checkpointStatePath: monoStatePath,
        terminalCursor: {
          stateHash: urgiisFingerprintJson(JSON.stringify(monoCensus)),
        },
      }),
    );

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
  });
});
