import { activeIngestionSources } from "@junkyard-index/inventory/source";
import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import {
  activeAutonomousSources,
  AUTONOMOUS_RUN_ID_PREFIX,
  authorizeScopedR2Key,
  canStartAutonomousRunner,
  createCoordinator,
  FAILURE_RETRY_DELAY_MS,
  filterLegacyEnabledSources,
  MAX_COOLDOWNS_PER_DAY,
  MAX_FAILURE_ATTEMPTS,
  MAX_LAUNCH_TIMEOUTS_PER_DAY,
  MAX_PUBLISH_ATTEMPTS,
  MAX_TOTAL_CRASH_RESTARTS_PER_DAY,
  MAX_ZERO_PROGRESS_CRASH_RESTARTS,
  mintRunLease,
  parseAutonomousSources,
  projectSourceDayRollup,
  PUBLISH_PAUSED_RETRY_DELAY_MS,
  PUBLISH_RETRY_BASE_DELAY_MS,
  PUBLISH_RETRY_MAX_DELAY_MS,
  PUBLISH_TIMEOUT_MS,
  runnerSharedGroup,
  sanitizeAutonomousSegment,
  sanitizeAutonomousStatusSnapshot,
  URGIIS_TENANT_CODES,
  WATCHDOG_HEARTBEAT_TIMEOUT_MS,
  type AutonomousRunnerKey,
} from "./autonomous-coordinator.ts";
import { IngestionDay, type IngestionSourceDay } from "./contracts.ts";
import { dueSources } from "./schedule.ts";

const DAY = Schema.decodeUnknownSync(IngestionDay)("2026-12-27");
const T0 = Date.parse("2026-12-27T04:00:00Z");

function makeDayRow(
  source: IngestionSourceDay["source"],
  overrides: Partial<IngestionSourceDay> = {},
): IngestionSourceDay {
  return {
    source,
    day: DAY,
    attempts: 1,
    failedAttempts: 0,
    published: false,
    validationRejected: false,
    lastStartedAt: T0,
    lastCompletedAt: null,
    lastRunId: `cf-${source}-${DAY}-1`,
    lastError: null,
    ...overrides,
  };
}

describe("AUTONOMOUS_CONTAINER_SOURCES parsing and shared-server group limits", () => {
  test("parses wildcard, monolithic urgiis expansion, specific tenants, and ignores unknown", () => {
    expect(parseAutonomousSources(undefined)).toEqual([]);
    expect(parseAutonomousSources("  ")).toEqual([]);
    expect(parseAutonomousSources("aero, urgiis:eagle, bogus, aero")).toEqual([
      "aero",
      "urgiis:eagle",
    ]);

    const expanded = parseAutonomousSources("urgiis");
    expect(expanded.length).toBe(URGIIS_TENANT_CODES.length);
    expect(expanded).toContain("urgiis:eagle");
    expect(expanded).toContain("urgiis:lambert");

    const all = parseAutonomousSources("*");
    expect(all).toContain("aero");
    expect(all).toContain("urgiis:fitz");
  });

  test("preserves vinplus=1 and urg:aws=2 group limits and URG tenant host groups", () => {
    expect(runnerSharedGroup("joliet")).toEqual({ group: "vinplus", limit: 1 });
    expect(runnerSharedGroup("littleton")).toEqual({ group: "vinplus", limit: 1 });
    expect(runnerSharedGroup("aviation")).toEqual({ group: "urg:aws", limit: 2 });
    expect(runnerSharedGroup("calton")).toEqual({ group: "urg:aws", limit: 2 });
    expect(runnerSharedGroup("urgiis:tilghmans")).toEqual({ group: "urg:aws", limit: 2 });
    expect(runnerSharedGroup("urgiis:lambert")).toEqual({ group: "urg:66.42.115.19", limit: 1 });
    expect(runnerSharedGroup("urgiis:stroud")).toEqual({ group: "boat", limit: 2 });
    expect(runnerSharedGroup("aero")).toBeNull();
  });
});

describe("Condition 4: dual-switch mutual exclusion", () => {
  test("blocks legacy urgiis when any single urgiis:<tenant> is autonomous or already ran autonomously today", () => {
    expect(filterLegacyEnabledSources(["aero", "urgiis", "joliet"], ["urgiis:eagle"])).toEqual([
      "aero",
      "joliet",
    ]);

    // Mid-day removal from AUTONOMOUS_CONTAINER_SOURCES still blocks legacy via active runners or auto- day row.
    expect(filterLegacyEnabledSources(["aero", "urgiis"], [], ["urgiis:eagle"])).toEqual(["aero"]);

    const autoRow = makeDayRow("urgiis", {
      lastRunId: `${AUTONOMOUS_RUN_ID_PREFIX}urgiis_eagle-${DAY}-1`,
    });

    expect(filterLegacyEnabledSources(["aero", "urgiis"], [], [], [autoRow])).toEqual(["aero"]);
  });

  test("blocks autonomous runner when legacy already ran or published that source on the same UTC day", () => {
    const legacyUrg = makeDayRow("urgiis", { attempts: 1, lastRunId: `cf-urgiis-${DAY}-1` });

    const blocked = canStartAutonomousRunner("urgiis:eagle", DAY, ["urgiis:eagle"], [legacyUrg]);
    expect(blocked.allowed).toBe(false);

    // An earlier autonomous run on the same day does NOT block sibling URG tenants.
    const autoUrg = makeDayRow("urgiis", {
      attempts: 1,
      lastRunId: `${AUTONOMOUS_RUN_ID_PREFIX}urgiis_fitz-${DAY}-1`,
    });

    expect(canStartAutonomousRunner("urgiis:eagle", DAY, ["urgiis:eagle"], [autoUrg]).allowed).toBe(
      true,
    );
  });
});

describe("Condition 5: per-run lease fencing and R2 key-prefix scoping", () => {
  test("enforces secret (401), live lease (409), traversal/cross-runner/cross-runId/DELETE scoping (403)", () => {
    const coord = createCoordinator(DAY, (k, d, ms) => mintRunLease(k, d, ms, "s1", "tok-live"));
    const started = coord.trigger("urgiis:eagle", T0);
    expect(started.ok).toBe(true);

    const runner = coord.runners.get("urgiis:eagle");
    expect(runner?.tag).toBe("RUNNING");

    if (runner?.tag !== "RUNNING") return;

    const lease = runner.lease;
    const safeRun = sanitizeAutonomousSegment(lease.runId);
    const validProg = `progress/v2/${DAY}/urgiis:eagle/parts/part-0.json`;
    const validManifest = `progress/v2/${DAY}/urgiis:eagle/complete-${safeRun}.json`;
    const validCp = `checkpoint-state/v1/${DAY}/urgiis:eagle/state.json.gz`;
    const validTermPut = `terminal-checkpoint-state/v1/urgiis:eagle/${safeRun}/s.json.gz`;
    const validTermGet = `terminal-checkpoint-state/v1/urgiis:eagle/older-run/s.json.gz`;
    const validRec = `recordings/v1/${DAY}/urgiis/${safeRun}/chunk-0.rec`;

    // Valid scoped grants succeed.
    expect(coord.authorizeR2(true, lease, "PUT", validProg).ok).toBe(true);
    expect(coord.authorizeR2(true, lease, "PUT", validManifest).ok).toBe(true);
    expect(coord.authorizeR2(true, lease, "PUT", validCp).ok).toBe(true);
    expect(coord.authorizeR2(true, lease, "PUT", validTermPut).ok).toBe(true);
    expect(coord.authorizeR2(true, lease, "GET", validTermGet).ok).toBe(true);
    expect(coord.authorizeR2(true, lease, "PUT", validRec).ok).toBe(true);

    // Bad secret -> 401.
    const badSecret = coord.authorizeR2(false, lease, "PUT", validProg);
    expect(badSecret.ok).toBe(false);

    if (!badSecret.ok) expect(badSecret.status).toBe(401);

    // Wrong lease token or wrong runId -> 409.
    const badTok = coord.authorizeR2(true, { ...lease, leaseToken: "tok-wrong" }, "PUT", validProg);
    expect(badTok.ok).toBe(false);

    if (!badTok.ok) expect(badTok.status).toBe(409);

    const badRun = coord.authorizeR2(true, { ...lease, runId: "auto-other" }, "PUT", validProg);
    expect(badRun.ok).toBe(false);

    if (!badRun.ok) expect(badRun.status).toBe(409);

    // Traversal, encoded traversal, cross-runner, cross-run manifest/terminal/recording, forbidden DELETE -> 403.
    const forbiddenCases: Array<readonly ["GET" | "PUT" | "DELETE", string]> = [
      ["PUT", `progress/v2/${DAY}/urgiis:eagle/../urgiis:fitz/parts/p.json`],
      ["PUT", `progress/v2/${DAY}/urgiis:eagle/%2e%2e/urgiis:fitz/parts/p.json`],
      ["PUT", `progress/v2/${DAY}/urgiis:eagle/parts\\evil.json`],
      ["PUT", `/progress/v2/${DAY}/urgiis:eagle/parts/p.json`],
      ["PUT", `progress/v2/${DAY}/urgiis:fitz/parts/p.json`],
      ["PUT", `progress/v2/2026-12-26/urgiis:eagle/parts/p.json`],
      ["PUT", `progress/v2/${DAY}/urgiis:eagle/complete-other-run.json`],
      ["PUT", `terminal-checkpoint-state/v1/urgiis:eagle/other-run/s.json.gz`],
      ["DELETE", validTermPut],
      ["GET", validRec],
      ["DELETE", validRec],
      ["PUT", `recordings/v1/${DAY}/urgiis/other-run/chunk-0.rec`],
      ["PUT", `recordings/v1/${DAY}/urgiis/${safeRun}/not-a-chunk.json`],
      ["PUT", `terminal-cursor/v1/urgiis.json`],
    ];

    for (const [op, key] of forbiddenCases) {
      const res = authorizeScopedR2Key(true, coord.runners, lease, op, key);
      expect(res.ok).toBe(false);

      if (!res.ok) expect(res.status).toBe(403);
    }
  });
});

describe("Watchdog crash cap, /drain zero-penalty resume, group queue, and URG rollup", () => {
  test("enforces vinplus=1 semaphore, frees it immediately on complete, and respects 3 zero-progress crash cap", () => {
    let seq = 0;

    const coord = createCoordinator(DAY, (k, d, ms) => {
      seq += 1;

      return mintRunLease(k, d, ms, `s${seq}`, `tok-${seq}`);
    });

    // vinplus limit is 1: joliet runs, littleton queues.
    expect(coord.trigger("joliet", T0).ok).toBe(true);
    expect(coord.trigger("littleton", T0 + 1).ok).toBe(true);
    expect(coord.runners.get("joliet")?.tag).toBe("RUNNING");
    expect(coord.runners.get("littleton")?.tag).toBe("QUEUED_GROUP");

    // Completing joliet immediately destroys joliet and promotes littleton BEFORE joliet publishes.
    const jolietRunner = coord.runners.get("joliet");

    if (jolietRunner?.tag !== "RUNNING") throw new Error("expected joliet RUNNING");

    const comp = coord.handleCallback(
      jolietRunner.lease,
      { kind: "complete", manifest: `progress/v2/${DAY}/joliet/complete.json` },
      T0 + 10_000,
    );

    expect(comp.ok).toBe(true);
    expect(coord.runners.get("joliet")?.tag).toBe("PUBLISHING");
    expect(coord.runners.get("littleton")?.tag).toBe("RUNNING");

    // 4 consecutive missed heartbeats with 0 progress -> 3 restarts then HELD_FAILED.
    let now = T0 + 10_000;

    for (let i = 0; i <= MAX_ZERO_PROGRESS_CRASH_RESTARTS; i += 1) {
      now += WATCHDOG_HEARTBEAT_TIMEOUT_MS + 1_000;
      coord.watchdogTick(now);
    }

    const failed = coord.runners.get("littleton");
    expect(failed?.tag).toBe("HELD_FAILED");
  });

  test("graceful /drain pauses with 0 failedAttempts and resumes cleanly on clearDrain", () => {
    let seq = 0;

    const coord = createCoordinator(DAY, (k, d, ms) => {
      seq += 1;

      return mintRunLease(k, d, ms, `s${seq}`, `tok-${seq}`);
    });

    coord.trigger("aero", T0);
    const drain = coord.setDrain(T0 + 5_000, 60_000);
    expect(drain.effects).toHaveLength(1);
    expect(drain.effects[0]?.tag).toBe("RequestCheckpointAndStop");

    const running = coord.runners.get("aero");

    if (running?.tag !== "RUNNING") throw new Error("expected aero RUNNING");

    const ack = coord.handleCallback(
      running.lease,
      { kind: "interrupted_deploy", cp: `progress/v2/${DAY}/aero/checkpoint.json` },
      T0 + 6_000,
    );

    expect(ack.ok).toBe(true);

    const paused = coord.runners.get("aero");
    expect(paused?.tag).toBe("INTERRUPTED_DEPLOY");

    if (paused?.tag === "INTERRUPTED_DEPLOY") {
      expect(paused.meta.fails).toBe(0);
      expect(paused.meta.crashes).toBe(0);
      expect(paused.meta.cp).toBe(`progress/v2/${DAY}/aero/checkpoint.json`);
    }

    const resumed = coord.clearDrain(T0 + 10_000);
    expect(resumed.effects.some((e) => e.tag === "StartContainer")).toBe(true);
    expect(coord.runners.get("aero")?.tag).toBe("RUNNING");
  });

  test("URG source-day rollup never hides a failed tenant behind sibling tenants that published", () => {
    const coord = createCoordinator(DAY, (k, d, ms) => mintRunLease(k, d, ms, "s", `tok-${k}`));
    const expected: readonly AutonomousRunnerKey[] = ["urgiis:eagle", "urgiis:fitz"];

    // Publish eagle completely.
    coord.trigger("urgiis:eagle", T0);
    const eagle = coord.runners.get("urgiis:eagle");

    if (eagle?.tag !== "RUNNING") throw new Error("expected eagle RUNNING");

    coord.handleCallback(
      eagle.lease,
      { kind: "complete", manifest: `progress/v2/${DAY}/urgiis:eagle/complete.json` },
      T0 + 1_000,
    );
    const permit = coord.state().activePublish;

    if (!permit) throw new Error("expected eagle publish permit");

    coord.publishResult(permit, { kind: "published", accepted: 500 }, T0 + 2_000);

    // Reject fitz during publish.
    coord.trigger("urgiis:fitz", T0 + 3_000);
    const fitz = coord.runners.get("urgiis:fitz");

    if (fitz?.tag !== "RUNNING") throw new Error("expected fitz RUNNING");

    coord.handleCallback(
      fitz.lease,
      { kind: "complete", manifest: `progress/v2/${DAY}/urgiis:fitz/complete.json` },
      T0 + 4_000,
    );
    const fitzPermit = coord.state().activePublish;

    if (!fitzPermit) throw new Error("expected fitz publish permit");

    coord.publishResult(
      fitzPermit,
      { kind: "rejected", error: "yard drop guard rejected fitz" },
      T0 + 5_000,
    );

    const rollup = projectSourceDayRollup("urgiis", expected, coord.runners);
    expect(rollup.published).toBe(false);
    expect(rollup.publishedRunners).toBe(1);
    expect(rollup.expectedRunners).toBe(2);
    expect(rollup.validationRejected).toBe(true);
    expect(rollup.betterStackState).toBe("retrying");
    expect(rollup.lastError).toContain("urgiis:fitz");
    expect(rollup.lastError).toContain("yard drop guard rejected fitz");
  });
});

describe("Empty-env legacy equivalence and Phase 2 coordinator conditions", () => {
  test("when AUTONOMOUS_CONTAINER_SOURCES is empty, legacy dueSources is identical to main", () => {
    const legacyDays: readonly IngestionSourceDay[] = [
      makeDayRow("aero", { published: true, lastCompletedAt: T0 + 60_000 }),
      makeDayRow("urgiis", { attempts: 0, lastRunId: null }),
    ];

    const baselineDue = dueSources({
      days: legacyDays,
      enabledSources: activeIngestionSources,
      pausedSources: new Set(),
      nowMs: T0 + 120_000,
    });

    const autonomous = parseAutonomousSources(undefined);
    const filtered = filterLegacyEnabledSources(activeIngestionSources, autonomous, [], legacyDays);
    expect(filtered).toEqual(activeIngestionSources);

    const actualDue = dueSources({
      days: legacyDays,
      enabledSources: filtered,
      pausedSources: new Set(),
      nowMs: T0 + 120_000,
    });

    expect(actualDue).toEqual(baselineDue);
  });

  test("snapshot rehydration matches activePublish by runId and recovers timed-out or committed publishes", () => {
    let seq = 0;

    const makeLease = (k: AutonomousRunnerKey, d: typeof DAY, ms: number) => {
      seq += 1;

      return mintRunLease(k, d, ms, `s${seq}`, `tok-${seq}`);
    };

    const coord1 = createCoordinator(DAY, makeLease);
    coord1.trigger("aero", T0);
    const aero = coord1.runners.get("aero");

    if (aero?.tag !== "RUNNING") throw new Error("expected aero RUNNING");

    coord1.handleCallback(
      aero.lease,
      { kind: "complete", manifest: `progress/v2/${DAY}/aero/complete.json` },
      T0 + 1_000,
    );
    const permitBeforeRestart = coord1.state().activePublish;

    if (!permitBeforeRestart) throw new Error("expected active publish permit");

    // Rehydrate into a fresh coordinator instance (simulating DO eviction/restart).
    const coord2 = createCoordinator(DAY, makeLease, coord1.snapshot());

    // Old permit object reference from before restart still matches by runId.
    const committed = coord2.publishResult(
      permitBeforeRestart,
      { kind: "published", accepted: 42 },
      T0 + 2_000,
    );

    expect(committed.ok).toBe(true);
    expect(coord2.runners.get("aero")?.tag).toBe("PUBLISHED");

    // Verify PUBLISHING timeout recovery: if already committed in Postgres, marks PUBLISHED without retry.
    coord2.trigger("joliet", T0 + 3_000);
    const joliet = coord2.runners.get("joliet");

    if (joliet?.tag !== "RUNNING") throw new Error("expected joliet RUNNING");

    coord2.handleCallback(
      joliet.lease,
      { kind: "complete", manifest: `progress/v2/${DAY}/joliet/complete.json` },
      T0 + 4_000,
    );
    const jolietRunId = joliet.lease.runId;
    coord2.watchdogTick(T0 + 4_000 + PUBLISH_TIMEOUT_MS + 1_000, undefined, new Set([jolietRunId]));
    expect(coord2.runners.get("joliet")?.tag).toBe("PUBLISHED");
    expect(coord2.state().activePublish).toBeNull();
  });

  test("enforces failed 3-try/2h cooldown preserving cp, checkpoint-advance crash cap, cooldown cap, drain-queued trigger, and UTC midnight", () => {
    let seq = 0;

    const coord = createCoordinator(DAY, (k, d, ms) => {
      seq += 1;

      return mintRunLease(k, d, ms, `s${seq}`, `tok-${seq}`);
    });

    // 1. Trigger during drain queues as INTERRUPTED_DEPLOY and launches when drain clears.
    coord.setDrain(T0, 60_000);
    expect(coord.trigger("aero", T0 + 1_000).ok).toBe(true);
    expect(coord.runners.get("aero")?.tag).toBe("INTERRUPTED_DEPLOY");
    coord.clearDrain(T0 + 2_000);
    expect(coord.runners.get("aero")?.tag).toBe("RUNNING");

    // 2. Failed callback keeps cp and retries with 2h cooldown up to MAX_FAILURE_ATTEMPTS.
    let now = T0 + 3_000;

    for (let attempt = 1; attempt <= MAX_FAILURE_ATTEMPTS; attempt += 1) {
      const cur = coord.runners.get("aero");

      if (cur?.tag !== "RUNNING") throw new Error(`expected aero RUNNING on attempt ${attempt}`);

      coord.handleCallback(
        cur.lease,
        { kind: "failed", error: `parse error ${attempt}`, cp: `cp-${attempt}` },
        now,
      );

      if (attempt < MAX_FAILURE_ATTEMPTS) {
        const cd = coord.runners.get("aero");
        expect(cd?.tag).toBe("COOLDOWN");

        if (cd?.tag === "COOLDOWN") {
          expect(cd.meta.cp).toBe(`cp-${attempt}`);
          expect(cd.retryAt).toBe(now + FAILURE_RETRY_DELAY_MS);
        }

        now += FAILURE_RETRY_DELAY_MS + 1_000;
        coord.watchdogTick(now);
      }
    }

    expect(coord.runners.get("aero")?.tag).toBe("HELD_FAILED");

    // 3. Crash counter requires a NEW checkpoint (prog > 0 alone does not reset) and caps daily total crashes.
    coord.trigger("joliet", now);

    for (let i = 0; i <= MAX_TOTAL_CRASH_RESTARTS_PER_DAY; i += 1) {
      const cur = coord.runners.get("joliet");

      if (cur?.tag !== "RUNNING") break;

      coord.handleCallback(cur.lease, { kind: "heartbeat", prog: i + 1, cp: `cp-adv-${i}` }, now);
      now += WATCHDOG_HEARTBEAT_TIMEOUT_MS + 1_000;
      coord.watchdogTick(now);
    }

    expect(coord.runners.get("joliet")?.tag).toBe("HELD_FAILED");

    // 4. Daily cooldown cap settles into HELD_FAILED.
    coord.trigger("byot", now);

    for (let i = 0; i <= MAX_COOLDOWNS_PER_DAY; i += 1) {
      const cur = coord.runners.get("byot");

      if (cur?.tag !== "RUNNING") break;

      coord.handleCallback(
        cur.lease,
        { kind: "cooldown", retryMs: 60_000, mode: "refusal", cp: null },
        now,
      );

      if (i < MAX_COOLDOWNS_PER_DAY) {
        now += 61_000;
        coord.watchdogTick(now);
      }
    }

    expect(coord.runners.get("byot")?.tag).toBe("HELD_FAILED");

    // 5. Crossing UTC midnight preserves previous-day terminal state AND active overnight runs without double-start.
    coord.trigger("brandywine", now);
    const nextDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-28");
    coord.advanceDay(nextDay);
    expect(coord.day).toBe(nextDay);
    expect(coord.runners.get("aero")?.tag).toBe("HELD_FAILED");
    expect(coord.runners.get("brandywine")?.tag).toBe("RUNNING");
    // Overnight active run blocks double-start on the new day.
    expect(coord.trigger("brandywine", now + 1_000, nextDay).ok).toBe(false);
    // Previous-day terminal runner CAN start fresh on the new day.
    expect(coord.trigger("aero", now + 1_000, nextDay).ok).toBe(true);
    expect(coord.runners.get("aero")?.tag).toBe("RUNNING");
  });

  test("lost StartContainer (timeout before first heartbeat) does not burn crashes and caps at MAX_LAUNCH_TIMEOUTS_PER_DAY", () => {
    let seq = 0;

    const coord = createCoordinator(DAY, (k, d, ms) => {
      seq += 1;

      return mintRunLease(k, d, ms, `s${seq}`, `tok-${seq}`);
    });

    let now = T0;
    coord.trigger("aero", now);

    // 2 missed starts (no heartbeat ever received) do NOT consume crashes or totalCrashes.
    for (let i = 1; i <= 2; i += 1) {
      now += WATCHDOG_HEARTBEAT_TIMEOUT_MS + 1_000;
      const tick = coord.watchdogTick(now);
      expect(tick.effects.some((e) => e.tag === "DestroyContainer")).toBe(true);
      expect(tick.effects.some((e) => e.tag === "StartContainer")).toBe(true);
      const r = coord.runners.get("aero");
      expect(r?.tag).toBe("RUNNING");

      if (r?.tag === "RUNNING") {
        expect(r.everBeat).toBe(false);
        expect(r.meta.launchTimeouts).toBe(i);
        expect(r.meta.crashes).toBe(0);
        expect(r.meta.totalCrashes).toBe(0);
      }
    }

    // Once a container heartbeats, it still has its full zero-progress crash budget.
    const live = coord.runners.get("aero");

    if (live?.tag !== "RUNNING") throw new Error("expected aero RUNNING");

    coord.handleCallback(live.lease, { kind: "heartbeat", prog: 0, cp: null }, now + 5_000);
    const beaten = coord.runners.get("aero");

    if (beaten?.tag !== "RUNNING") throw new Error("expected aero RUNNING after beat");

    expect(beaten.everBeat).toBe(true);

    // Separate runner hitting MAX_LAUNCH_TIMEOUTS_PER_DAY + 1 without ever heartbeating settles to HELD_FAILED.
    coord.trigger("joliet", now);

    for (let i = 0; i <= MAX_LAUNCH_TIMEOUTS_PER_DAY; i += 1) {
      now += WATCHDOG_HEARTBEAT_TIMEOUT_MS + 1_000;
      coord.watchdogTick(now);
    }

    expect(coord.runners.get("joliet")?.tag).toBe("HELD_FAILED");
  });

  test("trigger arriving after UTC midnight while yesterday is active queues pendingTriggers and launches when yesterday finishes", () => {
    let seq = 0;

    const coord = createCoordinator(DAY, (k, d, ms) => {
      seq += 1;

      return mintRunLease(k, d, ms, `s${seq}`, `tok-${seq}`);
    });

    const nextDay = Schema.decodeUnknownSync(IngestionDay)("2026-12-28");
    coord.trigger("brandywine", T0);
    const day1 = coord.runners.get("brandywine");

    if (day1?.tag !== "RUNNING") throw new Error("expected brandywine RUNNING on DAY1");

    // Cross midnight and trigger DAY2 while DAY1 is still active -> queued in pendingTriggers.
    const skipped = coord.trigger("brandywine", T0 + 10_000, nextDay);
    expect(skipped.ok).toBe(false);
    expect(coord.state().pendingTriggers).toEqual([["brandywine", nextDay]]);

    // Finish DAY1 crawl and publish -> pump() automatically launches DAY2 immediately.
    coord.handleCallback(
      day1.lease,
      { kind: "complete", manifest: `progress/v2/${DAY}/brandywine/complete.json` },
      T0 + 20_000,
    );
    const permit = coord.state().activePublish;

    if (!permit) throw new Error("expected DAY1 publish permit");

    const done = coord.publishResult(permit, { kind: "published", accepted: 250 }, T0 + 25_000);
    expect(done.ok).toBe(true);

    if (!done.ok) throw new Error("expected publishResult ok");

    expect(done.effects.some((e) => e.tag === "StartContainer" && e.lease.day === nextDay)).toBe(
      true,
    );
    expect(coord.state().pendingTriggers).toEqual([]);

    const day2 = coord.runners.get("brandywine");
    expect(day2?.tag).toBe("RUNNING");

    if (day2?.tag === "RUNNING") expect(day2.day).toBe(nextDay);
  });

  test("removing a runner from AUTONOMOUS_CONTAINER_SOURCES stops cooldown relaunches, drains to IDLE, and sanitizeAutonomousStatusSnapshot strips leaseToken", () => {
    let enabled: readonly AutonomousRunnerKey[] = ["aero"];
    let seq = 0;

    const coord = createCoordinator(
      DAY,
      (k, d, ms) => {
        seq += 1;

        return mintRunLease(k, d, ms, `s${seq}`, `secret-lease-token-${seq}`);
      },
      undefined,
      () => true,
      (k) => enabled.includes(k),
    );

    coord.trigger("aero", T0);
    const sanitized = sanitizeAutonomousStatusSnapshot(coord.snapshot());
    expect(JSON.stringify(sanitized)).not.toContain("secret-lease-token-1");
    expect(sanitized?.runners[0]?.[1]).toMatchObject({
      tag: "RUNNING",
      lease: { runnerKey: "aero", day: DAY },
    });

    const cur = coord.runners.get("aero");

    if (cur?.tag !== "RUNNING") throw new Error("expected aero RUNNING");

    coord.handleCallback(
      cur.lease,
      { kind: "cooldown", mode: "refusal", retryMs: 60_000, cp: "cp-1" },
      T0 + 5_000,
    );
    expect(coord.runners.get("aero")?.tag).toBe("COOLDOWN");

    // Operator removes aero from AUTONOMOUS_CONTAINER_SOURCES before cooldown expires.
    enabled = [];

    const tick = coord.watchdogTick(T0 + 120_000);
    expect(tick.effects.filter((e) => e.tag === "StartContainer")).toEqual([]);
    expect(coord.runners.get("aero")).toEqual({ tag: "IDLE" });
  });

  test("R3-A P2 #3 & #4: finishPublish applies bounded retry backoff without head-of-line blocking, and transient paused publish resumes on unpause without day rejection", () => {
    let paused: ReadonlySet<string> = new Set();
    let seq = 0;

    const coord = createCoordinator(
      DAY,
      (k, d, ms) => {
        seq += 1;

        return mintRunLease(k, d, ms, `s${seq}`, `tok-${seq}`);
      },
      undefined,
      () => true,
      () => true,
      (k) => paused.has(k),
    );

    coord.trigger("aero", T0);
    coord.trigger("byot", T0);
    const aeroRun = coord.runners.get("aero");
    const byotRun = coord.runners.get("byot");

    if (aeroRun?.tag !== "RUNNING" || byotRun?.tag !== "RUNNING")
      throw new Error("expected aero and byot RUNNING");

    coord.handleCallback(
      aeroRun.lease,
      {
        kind: "complete",
        manifest: `progress/v2/${DAY}/aero/complete-${aeroRun.lease.runId}.json`,
      },
      T0 + 1_000,
    );
    coord.handleCallback(
      byotRun.lease,
      {
        kind: "complete",
        manifest: `progress/v2/${DAY}/byot/complete-${byotRun.lease.runId}.json`,
      },
      T0 + 1_500,
    );

    const aeroPermit1 = coord.state().activePublish;

    if (!aeroPermit1 || aeroPermit1.runnerKey !== "aero")
      throw new Error("expected aero activePublish attempt 1");

    // Attempt 1 fails transiently -> backs off by PUBLISH_RETRY_BASE_DELAY_MS (15s),
    // does NOT tight-loop, and immediately lets ready sibling `byot` publish without HOL blocking!
    const fail1At = T0 + 2_000;

    const fail1 = coord.publishResult(
      aeroPermit1,
      { kind: "held_failed", error: "transient lock timeout" },
      fail1At,
    );

    expect(fail1.ok).toBe(true);

    const aeroAfterFail1 = coord.runners.get("aero");
    expect(aeroAfterFail1?.tag).toBe("PUBLISH_QUEUED");

    if (aeroAfterFail1?.tag === "PUBLISH_QUEUED") {
      expect(aeroAfterFail1.tries).toBe(1);
      expect(aeroAfterFail1.retryAt).toBe(fail1At + PUBLISH_RETRY_BASE_DELAY_MS);
    }

    // Sibling `byot` became activePublish immediately!
    const byotPermit = coord.state().activePublish;
    expect(byotPermit?.runnerKey).toBe("byot");

    if (!byotPermit) throw new Error("expected byot activePublish");

    coord.publishResult(byotPermit, { kind: "published", accepted: 50 }, fail1At + 500);
    expect(coord.runners.get("byot")?.tag).toBe("PUBLISHED");
    expect(coord.state().activePublish).toBeNull();

    // Tick BEFORE retryAt must NOT dispatch StartPublish for aero.
    const earlyTick = coord.watchdogTick(fail1At + PUBLISH_RETRY_BASE_DELAY_MS - 1);
    expect(earlyTick.effects.filter((e) => e.tag === "StartPublish")).toEqual([]);
    expect(coord.state().activePublish).toBeNull();

    // Tick AT retryAt dispatches attempt 2!
    const retry2At = fail1At + PUBLISH_RETRY_BASE_DELAY_MS;
    const retry2Tick = coord.watchdogTick(retry2At);
    expect(retry2Tick.effects.filter((e) => e.tag === "StartPublish")).toHaveLength(1);
    const aeroPermit2 = coord.state().activePublish;
    expect(aeroPermit2?.attempt).toBe(2);

    if (!aeroPermit2) throw new Error("expected aero activePublish attempt 2");

    // Transient paused outcome during attempt 2 must NOT reject the day or burn attempt 2!
    paused = new Set(["aero"]);
    const pausedAt = retry2At + 1_000;

    const pausedRes = coord.publishResult(
      aeroPermit2,
      { kind: "paused", error: "Source aero is paused." },
      pausedAt,
    );

    expect(pausedRes.ok).toBe(true);
    expect(coord.state().activePublish).toBeNull();

    const aeroPaused = coord.runners.get("aero");
    expect(aeroPaused?.tag).toBe("PUBLISH_QUEUED");

    if (aeroPaused?.tag === "PUBLISH_QUEUED") {
      expect(aeroPaused.tries).toBe(1);
      expect(aeroPaused.retryAt).toBe(pausedAt + PUBLISH_PAUSED_RETRY_DELAY_MS);
    }

    // Even past retryAt, staying paused keeps aero queued without burning attempts or rejecting.
    const stillPausedTick = coord.watchdogTick(pausedAt + PUBLISH_PAUSED_RETRY_DELAY_MS + 5_000);
    expect(stillPausedTick.effects.filter((e) => e.tag === "StartPublish")).toEqual([]);
    expect(coord.runners.get("aero")?.tag).toBe("PUBLISH_QUEUED");

    // Operator unpauses aero -> next watchdog tick dispatches attempt 2 again!
    paused = new Set();
    const unpausedAt = pausedAt + PUBLISH_PAUSED_RETRY_DELAY_MS + 10_000;
    const unpausedTick = coord.watchdogTick(unpausedAt);
    expect(unpausedTick.effects.filter((e) => e.tag === "StartPublish")).toHaveLength(1);
    const aeroPermit2Again = coord.state().activePublish;
    expect(aeroPermit2Again?.attempt).toBe(2);

    if (!aeroPermit2Again) throw new Error("expected aero activePublish attempt 2 after unpause");

    // Second held_failed applies doubled backoff (30s, bounded by PUBLISH_RETRY_MAX_DELAY_MS).
    const fail2At = unpausedAt + 1_000;
    coord.publishResult(
      aeroPermit2Again,
      { kind: "held_failed", error: "second transient failure" },
      fail2At,
    );

    const aeroAfterFail2 = coord.runners.get("aero");
    expect(aeroAfterFail2?.tag).toBe("PUBLISH_QUEUED");

    if (aeroAfterFail2?.tag === "PUBLISH_QUEUED") {
      expect(aeroAfterFail2.tries).toBe(2);
      expect(aeroAfterFail2.retryAt).toBe(
        fail2At + Math.min(PUBLISH_RETRY_MAX_DELAY_MS, PUBLISH_RETRY_BASE_DELAY_MS * 2),
      );
    }

    // Attempt 3 fails transiently -> reaches PUBLISH_RETRY_MAX_DELAY_MS (60s cap) before attempt 4!
    const retry3At =
      fail2At + Math.min(PUBLISH_RETRY_MAX_DELAY_MS, PUBLISH_RETRY_BASE_DELAY_MS * 2);

    coord.watchdogTick(retry3At);
    const aeroPermit3 = coord.state().activePublish;
    expect(aeroPermit3?.attempt).toBe(3);

    if (!aeroPermit3) throw new Error("expected aero activePublish attempt 3");

    const fail3At = retry3At + 1_000;
    coord.publishResult(
      aeroPermit3,
      { kind: "held_failed", error: "third transient failure" },
      fail3At,
    );

    const aeroAfterFail3 = coord.runners.get("aero");
    expect(aeroAfterFail3?.tag).toBe("PUBLISH_QUEUED");

    if (aeroAfterFail3?.tag === "PUBLISH_QUEUED") {
      expect(aeroAfterFail3.tries).toBe(3);
      expect(aeroAfterFail3.retryAt).toBe(fail3At + PUBLISH_RETRY_MAX_DELAY_MS);
    }

    // Attempt 4 succeeds after hitting the 60s retry cap -> PUBLISHED on the same day!
    expect(MAX_PUBLISH_ATTEMPTS).toBe(4);
    const retry4At = fail3At + PUBLISH_RETRY_MAX_DELAY_MS;
    coord.watchdogTick(retry4At);
    const aeroPermit4 = coord.state().activePublish;
    expect(aeroPermit4?.attempt).toBe(4);

    if (!aeroPermit4) throw new Error("expected aero activePublish attempt 4");

    coord.publishResult(aeroPermit4, { kind: "published", accepted: 120 }, retry4At + 500);
    expect(coord.runners.get("aero")).toEqual({
      tag: "PUBLISHED",
      day: DAY,
      runId: aeroRun.lease.runId,
      accepted: 120,
    });
  });

  test("activeAutonomousSources excludes paused queued publishes while keeping non-paused active and queued publishes", () => {
    let paused: ReadonlySet<string> = new Set();
    let seq = 0;

    const coord = createCoordinator(
      DAY,
      (k, d, ms) => {
        seq += 1;

        return mintRunLease(k, d, ms, `s${seq}`, `tok-${seq}`);
      },
      undefined,
      () => true,
      () => true,
      (k) => paused.has(k),
    );

    coord.trigger("aero", T0);
    const aeroRun = coord.runners.get("aero");

    if (aeroRun?.tag !== "RUNNING") throw new Error("expected aero RUNNING");

    coord.handleCallback(
      aeroRun.lease,
      {
        kind: "complete",
        manifest: `progress/v2/${DAY}/aero/complete-${aeroRun.lease.runId}.json`,
      },
      T0 + 1_000,
    );

    // Active PUBLISHING source appears in activeAutonomousSources.
    expect(activeAutonomousSources(coord.snapshot())).toEqual(["aero"]);

    const aeroPermit = coord.state().activePublish;

    if (!aeroPermit) throw new Error("expected aero activePublish");

    // Source paused at publish start -> PUBLISH_QUEUED with paused=true -> excluded from deploy drain!
    paused = new Set(["aero"]);
    coord.publishResult(
      aeroPermit,
      { kind: "paused", error: "Source aero is paused." },
      T0 + 2_000,
    );
    expect(coord.runners.get("aero")?.tag).toBe("PUBLISH_QUEUED");
    expect(activeAutonomousSources(coord.snapshot())).toEqual([]);

    // Non-paused queued + publishing siblings still appear while paused aero stays excluded.
    coord.trigger("byot", T0 + 3_000);
    coord.trigger("harrys", T0 + 3_000);
    const byotRun = coord.runners.get("byot");
    const harrysRun = coord.runners.get("harrys");

    if (byotRun?.tag !== "RUNNING" || harrysRun?.tag !== "RUNNING")
      throw new Error("expected byot and harrys RUNNING");

    coord.handleCallback(
      byotRun.lease,
      {
        kind: "complete",
        manifest: `progress/v2/${DAY}/byot/complete-${byotRun.lease.runId}.json`,
      },
      T0 + 4_000,
    );
    coord.handleCallback(
      harrysRun.lease,
      {
        kind: "complete",
        manifest: `progress/v2/${DAY}/harrys/complete-${harrysRun.lease.runId}.json`,
      },
      T0 + 4_500,
    );

    expect(coord.runners.get("byot")?.tag).toBe("PUBLISHING");
    expect(coord.runners.get("harrys")?.tag).toBe("PUBLISH_QUEUED");
    expect(activeAutonomousSources(coord.snapshot()).sort()).toEqual(["byot", "harrys"]);

    // Unpausing aero after publish finishes makes aero active again on the next watchdog tick.
    const byotPermit = coord.state().activePublish;

    if (!byotPermit) throw new Error("expected byot activePublish");

    coord.publishResult(byotPermit, { kind: "published", accepted: 10 }, T0 + 5_000);
    const harrysPermit = coord.state().activePublish;

    if (!harrysPermit) throw new Error("expected harrys activePublish");

    coord.publishResult(harrysPermit, { kind: "published", accepted: 20 }, T0 + 5_500);
    expect(activeAutonomousSources(coord.snapshot())).toEqual([]);

    paused = new Set();
    coord.watchdogTick(T0 + 2_000 + PUBLISH_PAUSED_RETRY_DELAY_MS);
    expect(coord.runners.get("aero")?.tag).toBe("PUBLISHING");
    expect(activeAutonomousSources(coord.snapshot())).toEqual(["aero"]);
  });
});
