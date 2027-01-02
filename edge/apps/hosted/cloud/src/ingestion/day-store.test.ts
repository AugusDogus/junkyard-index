import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { addIngestionSourceDayFailedAttempts } from "../migrations/ingestion-source-day-failed-attempts.ts";
import { createIngestionSourceDay } from "../migrations/ingestion-source-day.ts";
import { createInventory } from "../migrations/inventory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { IngestionDay } from "./contracts.ts";
import {
  listResumableSources,
  listSourceDays,
  listSourceLastPublishedAt,
  recordAttemptPublished,
  recordAttemptStart,
  recordAttemptStop,
} from "./day-store.ts";
import { IngestionSource } from "@junkyard-index/inventory/source";
import {
  RESUME_DAYS,
  resumeDaysForSource,
  UTC_MIDNIGHT_CARRYOVER_OPT_OUTS,
} from "../ingestion-worker.ts";
import {
  CHECKPOINT_RESUME_ERROR,
  dueSources,
  formatCheckpointCooldownError,
  formatContainerUnavailableCooldownError,
  formatInternalRetryCapExceededError,
  formatInternalRetryError,
  INTERNAL_RETRY_BACKOFF_MS,
  INTERNAL_RETRY_DELAY_MS,
  MAX_CHECKPOINT_COOLDOWN_MS,
  REFUSAL_RETRY_BASE_DELAY_MS,
  RETRY_DELAY_MS,
  STALE_IN_FLIGHT_TAKEOVER_MS,
} from "./schedule.ts";

const runDb = <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* createInventory;
      yield* createCrawlerPublication;
      yield* addPublicationClock;
      yield* createIngestionSourceDay;
      yield* addIngestionSourceDayFailedAttempts;

      return yield* eff;
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

describe("day-store freshness and resumable queries", () => {
  test("listSourceLastPublishedAt returns max committed_at per known ingestion source and ignores null committed_at or unknown sources", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const digest = "a".repeat(64);

        yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, postal_code, lat, lng, updated_at)
          VALUES
            ('urgiis', 'u1', 'URG 1', 'Austin', 'TX', '78701', 30.2, -97.7, 1000),
            ('urgiis', 'u2', 'URG 2', 'Dallas', 'TX', '75201', 32.7, -96.8, 1000),
            ('byot', 'b1', 'BYOT 1', 'Waco', 'TX', '76701', 31.5, -97.1, 1000),
            ('unknown_legacy', 'x1', 'Old', 'X', 'TX', '75001', 30.0, -97.0, 1000)`;

        yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
          VALUES
            ('urgiis', 'u1', '2026-12-17', 1000, ${digest}, 10, 10, 1700000100000),
            ('urgiis', 'u2', '2026-12-17', 1000, ${digest}, 12, 12, 1700000200000),
            ('byot', 'b1', '2026-12-20', 1000, ${digest}, 5, 5, NULL),
            ('unknown_legacy', 'x1', '2026-12-20', 1000, ${digest}, 5, 5, 1700000300000)`;

        return yield* listSourceLastPublishedAt();
      }),
    );

    expect(result.get("urgiis")).toBe(1700000200000);
    expect(result.has("byot")).toBe(false);
    expect(result.size).toBe(1);
  });

  test("listResumableSources identifies prior-day saved checkpoints within each source's resumeDays window", async () => {
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-23");

    const result = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* sql`INSERT INTO inventory.ingestion_source_day
          (source, day, attempts, failed_attempts, published, validation_rejected, last_started_at, last_completed_at, last_error)
          VALUES
            -- urgiis: unfinished soft-deadline checkpoint 2 days ago (within resumeDays=2)
            ('urgiis', '2026-12-21', 41, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR}),
            -- byot: unfinished cooldown checkpoint yesterday (within resumeDays=1)
            ('byot', '2026-12-22', 17, 0, false, false, 1000, 2000, ${formatCheckpointCooldownError(300_000)}),
            -- hollanderstores: unfinished 2 days ago, but published yesterday => NOT resumable
            ('hollanderstores', '2026-12-21', 10, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR}),
            ('hollanderstores', '2026-12-22', 8, 0, true, false, 3000, 4000, NULL),
            -- pyp: failed yesterday clearing checkpoint => NOT resumable
            ('pyp', '2026-12-22', 2, 1, false, false, 1000, 2000, 'HTTP 500'),
            -- calton: container-unavailable deferral on chunk 1 => no saved checkpoint
            ('calton', '2026-12-22', 1, 0, false, false, 1000, 2000, ${formatContainerUnavailableCooldownError(1)}),
            -- row52: checkpoint 3 days ago, outside resumeDays=2 => NOT resumable
            ('row52', '2026-12-20', 5, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR})`;

        return yield* listResumableSources(day, {
          urgiis: 2,
          byot: 1,
          hollanderstores: 2,
          pyp: 2,
          calton: 2,
          row52: 2,
        });
      }),
    );

    expect([...result].sort()).toEqual(["byot", "urgiis"]);
  });

  test("RESUME_DAYS enrolls calton for 1-day carryover and day-store accepts transient cooldown resume rows", async () => {
    expect(RESUME_DAYS.calton).toBe(1);
    expect(RESUME_DAYS.hollanderstores).toBe(1);
    expect(RESUME_DAYS.urgiis).toBe(2);

    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-25");

    const { resumable, claimedAfterTransient } = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* sql`INSERT INTO inventory.ingestion_source_day
          (source, day, attempts, failed_attempts, published, validation_rejected, last_started_at, last_completed_at, last_error)
          VALUES
            ('calton', '2026-12-24', 4, 0, false, false, 1000, 2000, ${formatCheckpointCooldownError(300_000, "transient")})`;

        const resumable = yield* listResumableSources(day, RESUME_DAYS);

        const started1 = yield* recordAttemptStart({
          source: "calton",
          day,
          runId: "calton-run-1",
          startedAt: 10_000,
        });

        expect(started1).not.toBeNull();

        const stopped = yield* recordAttemptStop({
          source: "calton",
          day,
          runId: "calton-run-1",
          completedAt: 20_000,
          validationRejected: false,
          error: formatCheckpointCooldownError(300_000, "transient"),
        });

        expect(stopped?.failedAttempts).toBe(0);

        const tooEarly = yield* recordAttemptStart({
          source: "calton",
          day,
          runId: "calton-run-2-early",
          startedAt: 20_000 + 299_999,
        });

        expect(tooEarly).toBeNull();

        const claimedAfterTransient = yield* recordAttemptStart({
          source: "calton",
          day,
          runId: "calton-run-2",
          startedAt: 20_000 + 300_000,
        });

        return { resumable, claimedAfterTransient };
      }),
    );

    expect([...resumable]).toEqual(["calton"]);
    expect(claimedAfterTransient?.attempts).toBe(2);
    expect(claimedAfterTransient?.failedAttempts).toBe(0);
  });

  test("RESUME_DAYS generalizes 1-day UTC midnight carryover to all non-opted-out sources and keeps explicit opt-outs and urgiis=2", async () => {
    expect(RESUME_DAYS.urgiis).toBe(2);
    expect(resumeDaysForSource("urgiis")).toBe(2);

    // Explicit opt-outs have documented reasons and never carry over.
    expect(Object.keys(UTC_MIDNIGHT_CARRYOVER_OPT_OUTS).sort()).toEqual([
      "clearsalvage",
      "vanderhaags",
      "yard_os",
    ]);
    expect(RESUME_DAYS.clearsalvage).toBeUndefined();
    expect(RESUME_DAYS.vanderhaags).toBeUndefined();
    expect(RESUME_DAYS.yard_os).toBeUndefined();
    expect(resumeDaysForSource("clearsalvage")).toBe(0);
    expect(resumeDaysForSource("vanderhaags")).toBe(0);
    expect(resumeDaysForSource("yard_os")).toBe(0);

    for (const source of IngestionSource.literals) {
      if (source in UTC_MIDNIGHT_CARRYOVER_OPT_OUTS) {
        expect(RESUME_DAYS[source]).toBeUndefined();
        expect(resumeDaysForSource(source)).toBe(0);
      } else if (source === "urgiis") {
        expect(RESUME_DAYS[source]).toBe(2);
        expect(resumeDaysForSource(source)).toBe(2);
      } else {
        expect(RESUME_DAYS[source]).toBe(1);
        expect(resumeDaysForSource(source)).toBe(1);
      }
    }

    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-25");

    const resumable = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* sql`INSERT INTO inventory.ingestion_source_day
          (source, day, attempts, failed_attempts, published, validation_rejected, last_started_at, last_completed_at, last_error)
          VALUES
            -- Previously non-allowlisted multi-chunk sources: yesterday unfinished => resumable
            ('pullapart', '2026-12-24', 5, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR}),
            ('upullrparts', '2026-12-24', 3, 0, false, false, 1000, 2000, ${formatCheckpointCooldownError(300_000, "transient")}),
            ('row52', '2026-12-24', 12, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR}),
            ('rustyhook', '2026-12-24', 4, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR}),
            ('aero', '2026-12-24', 2, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR}),
            -- Opted-out sources (day-coupled reverification / 1h crawl limit) => NOT resumable
            ('vanderhaags', '2026-12-24', 4, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR}),
            ('clearsalvage', '2026-12-24', 2, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR}),
            -- Already published yesterday => NOT resumable
            ('weberbrothers', '2026-12-24', 6, 0, true, false, 1000, 2000, NULL),
            -- >1-day stale checkpoint (2 days ago) for a 1-day source => NOT resumable
            ('pullnsave', '2026-12-23', 4, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR})`;

        return yield* listResumableSources(day, RESUME_DAYS);
      }),
    );

    expect([...resumable].sort()).toEqual([
      "aero",
      "pullapart",
      "row52",
      "rustyhook",
      "upullrparts",
    ]);
  });
});

describe("recordAttemptStart atomic shared-origin group enforcement", () => {
  test("limit-1 shared group (vinplus / heavytruckparts) rejects overlapping peer claims and allows claim once peer completes or goes stale", async () => {
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-26");
    const T0 = Date.UTC(2026, 11, 26, 4, 0, 0);

    await runDb(
      Effect.gen(function* () {
        // Concurrent racing claims on limit-1 group `vinplus` allow strictly 1 winner.
        const [vinplusClaim, jolietClaim] = yield* Effect.all(
          [
            recordAttemptStart({
              source: "vinplus",
              day,
              runId: "vinplus-1",
              startedAt: T0,
            }),
            recordAttemptStart({
              source: "joliet",
              day,
              runId: "joliet-1",
              startedAt: T0 + 100,
            }),
          ],
          { concurrency: "unbounded" },
        );

        const winners = [vinplusClaim, jolietClaim].filter((claim) => claim !== null);
        expect(winners).toHaveLength(1);

        const activeSource = vinplusClaim !== null ? "vinplus" : "joliet";
        const activeRunId = vinplusClaim !== null ? "vinplus-1" : "joliet-1";
        const blockedSource = vinplusClaim !== null ? "joliet" : "vinplus";

        // Overlapping tick 5m later still cannot claim a 2nd peer in `vinplus`.
        const blockedAgain = yield* recordAttemptStart({
          source: blockedSource,
          day,
          runId: `${blockedSource}-2`,
          startedAt: T0 + 5 * 60_000,
        });

        expect(blockedAgain).toBeNull();

        // Once the active peer completes, the waiting peer can claim immediately.
        yield* recordAttemptPublished({
          source: activeSource,
          day,
          runId: activeRunId,
          completedAt: T0 + 6 * 60_000,
        });

        const afterFinish = yield* recordAttemptStart({
          source: blockedSource,
          day,
          runId: `${blockedSource}-3`,
          startedAt: T0 + 6 * 60_000 + 1_000,
        });

        expect(afterFinish?.attempts).toBe(1);

        // Dead in-flight peer older than STALE_IN_FLIGHT_TAKEOVER_MS (20m) does NOT block `heavytruckparts`.
        const htpClaim = yield* recordAttemptStart({
          source: "heavytruckparts",
          day,
          runId: "htp-1",
          startedAt: T0,
        });

        expect(htpClaim?.attempts).toBe(1);

        const cstruckBlocked = yield* recordAttemptStart({
          source: "cstruck",
          day,
          runId: "cstruck-1",
          startedAt: T0 + STALE_IN_FLIGHT_TAKEOVER_MS - 1,
        });

        expect(cstruckBlocked).toBeNull();

        const cstruckAfterStale = yield* recordAttemptStart({
          source: "cstruck",
          day,
          runId: "cstruck-2",
          startedAt: T0 + STALE_IN_FLIGHT_TAKEOVER_MS,
        });

        expect(cstruckAfterStale?.attempts).toBe(1);
      }),
    );
  }, 15_000);

  test("urg:aws allows 2 concurrent claims, blocks a 3rd, respects stale takeover, and enforces 2->1 fallback on unresolved 403/429 refusals", async () => {
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-26");
    const T0 = Date.UTC(2026, 11, 26, 4, 0, 0);

    await runDb(
      Effect.gen(function* () {
        // Concurrent racing claims across 3 urg:aws sources allow strictly 2 winners.
        const [caltonClaim, centralClaim, aviationClaim] = yield* Effect.all(
          [
            recordAttemptStart({ source: "calton", day, runId: "calton-1", startedAt: T0 }),
            recordAttemptStart({
              source: "central",
              day,
              runId: "central-1",
              startedAt: T0 + 100,
            }),
            recordAttemptStart({
              source: "aviation",
              day,
              runId: "aviation-1",
              startedAt: T0 + 200,
            }),
          ],
          { concurrency: "unbounded" },
        );

        const claimed = [
          { source: "calton" as const, runId: "calton-1", claim: caltonClaim },
          { source: "central" as const, runId: "central-1", claim: centralClaim },
          { source: "aviation" as const, runId: "aviation-1", claim: aviationClaim },
        ];

        const active = claimed.filter((entry) => entry.claim !== null);
        const denied = claimed.filter((entry) => entry.claim === null);
        expect(active).toHaveLength(2);
        expect(denied).toHaveLength(1);

        const firstActive = active[0];
        const secondActive = active[1];
        const waiting = denied[0];

        if (!firstActive || !secondActive || !waiting) {
          throw new Error("Expected 2 active and 1 denied urg:aws claims");
        }

        // If one of the 2 active urg:aws sources hits HTTP 403 (unresolved refusal),
        // urg:aws falls back from concurrency 2 -> 1 at claim time: while the other
        // peer is still in flight, a 3rd urg:aws source MUST be rejected.
        yield* recordAttemptStop({
          source: secondActive.source,
          day,
          runId: secondActive.runId,
          completedAt: T0 + 2 * 60_000,
          validationRejected: false,
          error: "Connector failed: received HTTP 403 Forbidden",
        });

        const blockedByFallback = yield* recordAttemptStart({
          source: waiting.source,
          day,
          runId: `${waiting.source}-fallback-blocked`,
          startedAt: T0 + 3 * 60_000,
        });

        expect(blockedByFallback).toBeNull();

        // Once the remaining in-flight peer completes, 1 urg:aws source can run under fallback.
        yield* recordAttemptPublished({
          source: firstActive.source,
          day,
          runId: firstActive.runId,
          completedAt: T0 + 4 * 60_000,
        });

        const allowedSingle = yield* recordAttemptStart({
          source: waiting.source,
          day,
          runId: `${waiting.source}-single`,
          startedAt: T0 + 4 * 60_000 + 1_000,
        });

        expect(allowedSingle?.attempts).toBe(1);

        // While waiting.source is running under 2->1 fallback, jimsimport is still blocked.
        const jimsBlocked = yield* recordAttemptStart({
          source: "jimsimport",
          day,
          runId: "jims-blocked",
          startedAt: T0 + 5 * 60_000,
        });

        expect(jimsBlocked).toBeNull();

        // When the 403-refused source clears by publishing, urg:aws recovers to concurrency 2.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE inventory.ingestion_source_day
          SET published = true, last_error = NULL, last_completed_at = ${T0 + 6 * 60_000}
          WHERE source = ${secondActive.source} AND day = ${day}::date`;

        const jimsRecovered = yield* recordAttemptStart({
          source: "jimsimport",
          day,
          runId: "jims-recovered",
          startedAt: T0 + 6 * 60_000 + 1_000,
        });

        expect(jimsRecovered?.attempts).toBe(1);

        // Active rate-limit refusal cooldown blocks peers until the cooldown expires.
        yield* recordAttemptStop({
          source: "jimsimport",
          day,
          runId: "jims-recovered",
          completedAt: T0 + 7 * 60_000,
          validationRejected: false,
          error: formatCheckpointCooldownError(300_000),
        });

        yield* recordAttemptPublished({
          source: waiting.source,
          day,
          runId: `${waiting.source}-single`,
          completedAt: T0 + 7 * 60_000,
        });

        const scottsDuringCooldown = yield* recordAttemptStart({
          source: "scotts",
          day,
          runId: "scotts-during-cooldown",
          startedAt: T0 + 8 * 60_000,
        });

        expect(scottsDuringCooldown).toBeNull();

        const scottsAfterCooldown = yield* recordAttemptStart({
          source: "scotts",
          day,
          runId: "scotts-after-cooldown",
          startedAt: T0 + 7 * 60_000 + 300_000,
        });

        expect(scottsAfterCooldown?.attempts).toBe(1);

        // Stale in-flight peer on urg:aws (>= 20m old) does NOT count against the 2-slot cap.
        yield* sql`UPDATE inventory.ingestion_source_day
          SET published = true, last_error = NULL, last_completed_at = ${T0 + 12 * 60_000}
          WHERE source IN ('jimsimport', 'scotts') AND day = ${day}::date`;

        const stalePeerTime = T0 + 13 * 60_000;
        yield* sql`UPDATE inventory.ingestion_source_day
          SET published = false, last_error = NULL, last_started_at = ${stalePeerTime}, last_completed_at = NULL
          WHERE source = ${firstActive.source} AND day = ${day}::date`;
        yield* sql`UPDATE inventory.ingestion_source_day
          SET published = false, last_error = NULL, last_started_at = ${stalePeerTime + STALE_IN_FLIGHT_TAKEOVER_MS - 60_000}, last_completed_at = NULL
          WHERE source = ${secondActive.source} AND day = ${day}::date`;
        yield* sql`DELETE FROM inventory.ingestion_source_day
          WHERE source = ${waiting.source} AND day = ${day}::date`;

        // At stalePeerTime + 20m: firstActive is stale (20m old) and secondActive is live (1m old),
        // so only 1 live peer counts toward the 2-slot urg:aws limit and waiting.source claims cleanly.
        const claimedOverStalePeer = yield* recordAttemptStart({
          source: waiting.source,
          day,
          runId: `${waiting.source}-over-stale`,
          startedAt: stalePeerTime + STALE_IN_FLIGHT_TAKEOVER_MS,
        });

        expect(claimedOverStalePeer?.attempts).toBe(1);
      }),
    );
  }, 15_000);
});

describe("day-store spaced retry claims without daily 3-try cap", () => {
  test("allows claiming past 3 external failures after 2h, enforces escalating 403/429 backoff, and retries internal failures in minutes without incrementing failed_attempts", async () => {
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-27");
    const T0 = Date.UTC(2026, 11, 27, 4, 0, 0);

    await runDb(
      Effect.gen(function* () {
        // 1. Ordinary external failures increment failed_attempts and keep claiming past 3 (attempts 1..5).
        let now = T0;

        for (let attempt = 1; attempt <= 5; attempt += 1) {
          const claimed = yield* recordAttemptStart({
            source: "aero",
            day,
            runId: `aero-ext-${attempt}`,
            startedAt: now,
          });

          expect(claimed?.attempts).toBe(attempt);
          expect(claimed?.failedAttempts).toBe(attempt - 1);

          const stopped = yield* recordAttemptStop({
            source: "aero",
            day,
            runId: `aero-ext-${attempt}`,
            completedAt: now + 10_000,
            validationRejected: false,
            error: `Container returned HTTP 500: {"error":"Upstream parse error ${attempt}"}`,
          });

          expect(stopped?.failedAttempts).toBe(attempt);

          // Too early by 1ms before 2h -> rejected.
          const tooEarly = yield* recordAttemptStart({
            source: "aero",
            day,
            runId: `aero-early-${attempt}`,
            startedAt: now + 10_000 + RETRY_DELAY_MS - 1,
          });

          expect(tooEarly).toBeNull();
          now = now + 10_000 + RETRY_DELAY_MS;
        }

        // 2. Internal failures do NOT increment failed_attempts and claim after INTERNAL_RETRY_DELAY_MS (2m).
        const intStart = yield* recordAttemptStart({
          source: "army",
          day,
          runId: "army-int-1",
          startedAt: T0,
        });

        expect(intStart?.attempts).toBe(1);

        const intStop = yield* recordAttemptStop({
          source: "army",
          day,
          runId: "army-int-1",
          completedAt: T0 + 10_000,
          validationRejected: false,
          error: 'Container returned HTTP 500: {"error":"Three-minute chunk deadline exceeded"}',
        });

        expect(intStop?.failedAttempts).toBe(0);

        const intTooEarly = yield* recordAttemptStart({
          source: "army",
          day,
          runId: "army-int-early",
          startedAt: T0 + 10_000 + INTERNAL_RETRY_DELAY_MS - 1,
        });

        expect(intTooEarly).toBeNull();

        const intRetry = yield* recordAttemptStart({
          source: "army",
          day,
          runId: "army-int-2",
          startedAt: T0 + 10_000 + INTERNAL_RETRY_DELAY_MS,
        });

        expect(intRetry?.attempts).toBe(2);
        expect(intRetry?.failedAttempts).toBe(0);

        // 3. External 403/429 failures enforce escalating refusal backoff (4h on 1st, 8h on 2nd).
        const ref1Start = yield* recordAttemptStart({
          source: "budget",
          day,
          runId: "budget-403-1",
          startedAt: T0,
        });

        expect(ref1Start?.attempts).toBe(1);

        const ref1Stop = yield* recordAttemptStop({
          source: "budget",
          day,
          runId: "budget-403-1",
          completedAt: T0 + 10_000,
          validationRejected: false,
          error:
            'HTTP worker (cf-placement=local-IAD) returned HTTP 500: {"error":"HTTP 429 Too Many Requests"}',
        });

        expect(ref1Stop?.failedAttempts).toBe(1);

        // Still blocked at 2h and at 4h - 1ms; allowed at 4h.
        expect(
          yield* recordAttemptStart({
            source: "budget",
            day,
            runId: "budget-403-2h",
            startedAt: T0 + 10_000 + RETRY_DELAY_MS,
          }),
        ).toBeNull();

        const ref2Start = yield* recordAttemptStart({
          source: "budget",
          day,
          runId: "budget-403-2",
          startedAt: T0 + 10_000 + REFUSAL_RETRY_BASE_DELAY_MS,
        });

        expect(ref2Start?.attempts).toBe(2);

        yield* recordAttemptStop({
          source: "budget",
          day,
          runId: "budget-403-2",
          completedAt: T0 + 20_000 + REFUSAL_RETRY_BASE_DELAY_MS,
          validationRejected: false,
          error: 'Container returned HTTP 500: {"error":"Expected HTTP 200, received HTTP 403"}',
        });

        // 2nd refusal escalates to 8h: blocked at 4h, allowed at 8h.
        expect(
          yield* recordAttemptStart({
            source: "budget",
            day,
            runId: "budget-403-4h-second",
            startedAt: T0 + 20_000 + REFUSAL_RETRY_BASE_DELAY_MS + REFUSAL_RETRY_BASE_DELAY_MS,
          }),
        ).toBeNull();

        const ref3Start = yield* recordAttemptStart({
          source: "budget",
          day,
          runId: "budget-403-3",
          startedAt: T0 + 20_000 + REFUSAL_RETRY_BASE_DELAY_MS + 8 * 60 * 60_000,
        });

        expect(ref3Start?.attempts).toBe(3);
        expect(ref3Start?.failedAttempts).toBe(2);
      }),
    );
  }, 15_000);

  test("preserves explicit 6-hour supplier cooldowns in claim SQL and enforces progressive internal retry backoff", async () => {
    await runDb(
      Effect.gen(function* () {
        const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-22");
        const T0 = Date.parse("2026-12-22T01:00:00Z");
        const sixHoursMs = 6 * 60 * 60_000;

        // 1. Explicit 6-hour supplier cooldown must NOT be truncated to 60m.
        const first = yield* recordAttemptStart({
          source: "aero",
          day,
          runId: "aero-6h-1",
          startedAt: T0,
        });

        expect(first?.attempts).toBe(1);

        yield* recordAttemptStop({
          source: "aero",
          day,
          runId: "aero-6h-1",
          completedAt: T0 + 10_000,
          validationRejected: false,
          error: formatCheckpointCooldownError(sixHoursMs),
        });

        // Blocked at +1h (MAX_CHECKPOINT_COOLDOWN_MS) and +5h59m, allowed at +6h.
        expect(
          yield* recordAttemptStart({
            source: "aero",
            day,
            runId: "aero-6h-at-1h",
            startedAt: T0 + 10_000 + MAX_CHECKPOINT_COOLDOWN_MS,
          }),
        ).toBeNull();
        expect(
          yield* recordAttemptStart({
            source: "aero",
            day,
            runId: "aero-6h-at-5h59m",
            startedAt: T0 + 10_000 + sixHoursMs - 60_000,
          }),
        ).toBeNull();

        const afterSixHours = yield* recordAttemptStart({
          source: "aero",
          day,
          runId: "aero-6h-2",
          startedAt: T0 + 10_000 + sixHoursMs,
        });

        expect(afterSixHours?.attempts).toBe(2);
        expect(afterSixHours?.failedAttempts).toBe(0);

        // 2. Progressive internal retry backoff (2m -> 5m -> 15m -> 30m) then escalated 2h.
        let cursorMs = T0;

        for (let retry = 1; retry <= INTERNAL_RETRY_BACKOFF_MS.length; retry += 1) {
          const started = yield* recordAttemptStart({
            source: "army",
            day,
            runId: `army-int-${retry}`,
            startedAt: cursorMs,
          });

          expect(started?.attempts).toBe(retry);
          expect(started?.failedAttempts).toBe(0);

          const completedAt = cursorMs + 5_000;

          const stopped = yield* recordAttemptStop({
            source: "army",
            day,
            runId: `army-int-${retry}`,
            completedAt,
            validationRejected: false,
            error: formatInternalRetryError("Container returned HTTP 503.", retry),
          });

          expect(stopped?.failedAttempts).toBe(0);
          const expectedDelay = INTERNAL_RETRY_BACKOFF_MS[retry - 1] ?? INTERNAL_RETRY_DELAY_MS;

          expect(
            yield* recordAttemptStart({
              source: "army",
              day,
              runId: `army-int-${retry}-early`,
              startedAt: completedAt + expectedDelay - 1_000,
            }),
          ).toBeNull();

          cursorMs = completedAt + expectedDelay;
        }

        // 5th consecutive internal failure escalates to 2h and increments failed_attempts.
        const fifth = yield* recordAttemptStart({
          source: "army",
          day,
          runId: "army-int-5",
          startedAt: cursorMs,
        });

        expect(fifth?.attempts).toBe(5);

        const escalatedStop = yield* recordAttemptStop({
          source: "army",
          day,
          runId: "army-int-5",
          completedAt: cursorMs + 5_000,
          validationRejected: false,
          error: formatInternalRetryCapExceededError("Container returned HTTP 503."),
        });

        expect(escalatedStop?.failedAttempts).toBe(1);
        expect(
          yield* recordAttemptStart({
            source: "army",
            day,
            runId: "army-int-5-at-30m",
            startedAt: cursorMs + 5_000 + 30 * 60_000,
          }),
        ).toBeNull();

        const sixth = yield* recordAttemptStart({
          source: "army",
          day,
          runId: "army-int-6",
          startedAt: cursorMs + 5_000 + RETRY_DELAY_MS,
        });

        expect(sixth?.attempts).toBe(6);
        expect(sixth?.failedAttempts).toBe(1);
      }),
    );
  }, 15_000);

  test("allowRepublish claims unpublished backoff and validation_rejected rows immediately (clearing validation_rejected) while preserving in-flight, holdOpen, attempt-cap, and cron guards", async () => {
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-31");
    const T0 = Date.UTC(2026, 11, 31, 4, 0, 0);

    await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        // 1. Unpublished external failure (inside 2h backoff): cron blocked, allowRepublish claims immediately.
        yield* recordAttemptStart({
          source: "fenix",
          day,
          runId: "fenix-1",
          startedAt: T0,
        });

        yield* recordAttemptStop({
          source: "fenix",
          day,
          runId: "fenix-1",
          completedAt: T0 + 10_000,
          validationRejected: false,
          error: 'Container returned HTTP 500: {"error":"footer provenance mismatch"}',
        });

        expect(
          yield* recordAttemptStart({
            source: "fenix",
            day,
            runId: "fenix-cron-early",
            startedAt: T0 + 60_000,
            allowRepublish: false,
          }),
        ).toBeNull();

        const fenixRepublish = yield* recordAttemptStart({
          source: "fenix",
          day,
          runId: "fenix-op-republish",
          startedAt: T0 + 60_000,
          allowRepublish: true,
        });

        expect(fenixRepublish?.attempts).toBe(2);
        expect(fenixRepublish?.failedAttempts).toBe(1);

        // Concurrent allowRepublish while fenix is actively in-flight is blocked!
        expect(
          yield* recordAttemptStart({
            source: "fenix",
            day,
            runId: "fenix-op-overlap",
            startedAt: T0 + 70_000,
            allowRepublish: true,
          }),
        ).toBeNull();

        // 2. Unpublished 403 refusal failure (inside 4h backoff): cron blocked, allowRepublish claims immediately.
        yield* recordAttemptStart({
          source: "rightway",
          day,
          runId: "rightway-1",
          startedAt: T0,
        });

        yield* recordAttemptStop({
          source: "rightway",
          day,
          runId: "rightway-1",
          completedAt: T0 + 10_000,
          validationRejected: false,
          error: 'Container returned HTTP 500: {"error":"Expected HTTP 200, received HTTP 403"}',
        });

        expect(
          yield* recordAttemptStart({
            source: "rightway",
            day,
            runId: "rightway-cron-early",
            startedAt: T0 + RETRY_DELAY_MS,
            allowRepublish: false,
          }),
        ).toBeNull();

        const rightwayRepublish = yield* recordAttemptStart({
          source: "rightway",
          day,
          runId: "rightway-op-republish",
          startedAt: T0 + 60_000,
          allowRepublish: true,
        });

        expect(rightwayRepublish?.attempts).toBe(2);
        expect(rightwayRepublish?.failedAttempts).toBe(1);

        // 3. Previously validation_rejected unpublished row: cron blocked, allowRepublish claims and clears validation_rejected.
        yield* recordAttemptStart({
          source: "hollanderstores",
          day,
          runId: "hollander-1",
          startedAt: T0,
        });

        yield* recordAttemptStop({
          source: "hollanderstores",
          day,
          runId: "hollander-1",
          completedAt: T0 + 10_000,
          validationRejected: true,
          error: "Source census is below its absolute or previous accepted count floor.",
        });

        expect(
          yield* recordAttemptStart({
            source: "hollanderstores",
            day,
            runId: "hollander-cron-blocked",
            startedAt: T0 + RETRY_DELAY_MS * 4,
            allowRepublish: false,
          }),
        ).toBeNull();

        const hollanderRepublish = yield* recordAttemptStart({
          source: "hollanderstores",
          day,
          runId: "hollander-op-republish",
          startedAt: T0 + 60_000,
          allowRepublish: true,
        });

        expect(hollanderRepublish?.attempts).toBe(2);

        const hollanderRows = yield* sql<{
          published: boolean;
          validation_rejected: boolean;
          last_completed_at: number | null;
          last_run_id: string | null;
        }>`SELECT published, validation_rejected, last_completed_at, last_run_id
          FROM inventory.ingestion_source_day
          WHERE source = 'hollanderstores' AND day = ${day}::date`;

        expect(hollanderRows[0]).toEqual({
          published: false,
          validation_rejected: false,
          last_completed_at: null,
          last_run_id: "hollander-op-republish",
        });

        // 4. Exhausted attempts (>= 96) and explicit holdOpen rows stay blocked even on allowRepublish: true.
        yield* sql`INSERT INTO inventory.ingestion_source_day
          (source, day, attempts, failed_attempts, published, validation_rejected, last_started_at, last_completed_at, last_run_id, last_error)
          VALUES
            ('budget', ${day}::date, 96, 5, false, false, ${T0}, ${T0 + 10_000}, 'budget-cap', 'HTTP 500'),
            ('army', ${day}::date, 1, 0, false, false, ${T0}, NULL, 'army-hold', 'Supplier requested a cooldown of 60000 ms.')`;

        expect(
          yield* recordAttemptStart({
            source: "budget",
            day,
            runId: "budget-op-over-cap",
            startedAt: T0 + 60_000,
            allowRepublish: true,
          }),
        ).toBeNull();

        expect(
          yield* recordAttemptStart({
            source: "army",
            day,
            runId: "army-op-hold-open",
            startedAt: T0 + STALE_IN_FLIGHT_TAKEOVER_MS * 3,
            allowRepublish: true,
          }),
        ).toBeNull();
      }),
    );
  }, 15_000);
});

describe("recordAttemptStart requirePublished guard for scoped single-yard republishes", () => {
  test("refuses untouched and checkpoint-held unpublished days without creating or corrupting rows, while allowing and preserving published days", async () => {
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-30");
    const T0 = Date.UTC(2026, 11, 30, 8, 0, 0);

    await runDb(
      Effect.gen(function* () {
        // 1. Untouched day: requirePublished must NOT insert a row or claim, so dueSources still schedules urgiis.
        const untouchedClaim = yield* recordAttemptStart({
          source: "urgiis",
          day,
          runId: "cf-urgiis-scoped-untouched",
          startedAt: T0,
          allowRepublish: true,
          requirePublished: true,
        });

        expect(untouchedClaim).toBeNull();
        const afterUntouched = yield* listSourceDays(day);
        expect(afterUntouched).toEqual([]);
        expect(
          dueSources({
            days: afterUntouched,
            enabledSources: ["urgiis"],
            pausedSources: new Set(),
            nowMs: T0 + 1_000,
          }),
        ).toEqual(["urgiis"]);
        expect(
          dueSources({
            days: afterUntouched,
            enabledSources: ["urgiis"],
            pausedSources: new Set(),
            nowMs: T0 + 1_000,
            republish: true,
            requirePublished: true,
          }),
        ).toEqual([]);

        // 2. Checkpoint-held unpublished day: requirePublished refuses claim and leaves row intact.
        const mainChunk1 = yield* recordAttemptStart({
          source: "urgiis",
          day,
          runId: "cf-urgiis-main-chunk-1",
          startedAt: T0 + 10_000,
        });

        expect(mainChunk1?.attempts).toBe(1);

        yield* recordAttemptStop({
          source: "urgiis",
          day,
          runId: "cf-urgiis-main-chunk-1",
          completedAt: T0 + 20_000,
          validationRejected: false,
          error: CHECKPOINT_RESUME_ERROR,
        });

        const heldClaim = yield* recordAttemptStart({
          source: "urgiis",
          day,
          runId: "cf-urgiis-scoped-while-held",
          startedAt: T0 + 60_000,
          allowRepublish: true,
          requirePublished: true,
        });

        expect(heldClaim).toBeNull();

        const afterHeld = yield* listSourceDays(day);
        expect(afterHeld).toHaveLength(1);
        expect(afterHeld[0]).toMatchObject({
          source: "urgiis",
          attempts: 1,
          published: false,
          validationRejected: false,
          lastRunId: "cf-urgiis-main-chunk-1",
          lastError: CHECKPOINT_RESUME_ERROR,
        });

        expect(
          dueSources({
            days: afterHeld,
            enabledSources: ["urgiis"],
            pausedSources: new Set(),
            nowMs: T0 + 60_000,
          }),
        ).toEqual(["urgiis"]);

        // 3. Full pass finishes and publishes today.
        const mainChunk2 = yield* recordAttemptStart({
          source: "urgiis",
          day,
          runId: "cf-urgiis-main-chunk-2",
          startedAt: T0 + 65_000,
        });

        expect(mainChunk2?.attempts).toBe(2);

        yield* recordAttemptPublished({
          source: "urgiis",
          day,
          runId: "cf-urgiis-main-chunk-2",
          completedAt: T0 + 90_000,
        });

        // 4. Scoped republish now claims cleanly, rejects without flipping published or setting validation_rejected.
        const scopedRejectedClaim = yield* recordAttemptStart({
          source: "urgiis",
          day,
          runId: "cf-urgiis-scoped-reject",
          startedAt: T0 + 120_000,
          allowRepublish: true,
          requirePublished: true,
        });

        expect(scopedRejectedClaim?.attempts).toBe(3);

        // Concurrent scoped claim while in-flight is blocked.
        const concurrentScoped = yield* recordAttemptStart({
          source: "urgiis",
          day,
          runId: "cf-urgiis-scoped-overlap",
          startedAt: T0 + 125_000,
          allowRepublish: true,
          requirePublished: true,
        });

        expect(concurrentScoped).toBeNull();

        yield* recordAttemptStop({
          source: "urgiis",
          day,
          runId: "cf-urgiis-scoped-reject",
          completedAt: T0 + 130_000,
          validationRejected: true,
          error: "Yard tilghmans rejected.",
          requirePublished: true,
        });

        const afterScopedReject = yield* listSourceDays(day);
        expect(afterScopedReject[0]).toMatchObject({
          source: "urgiis",
          attempts: 3,
          published: true,
          validationRejected: false,
          lastCompletedAt: T0 + 130_000,
          lastRunId: "cf-urgiis-scoped-reject",
        });

        // 5. Subsequent scoped republish succeeds and preserves published = true.
        const scopedOkClaim = yield* recordAttemptStart({
          source: "urgiis",
          day,
          runId: "cf-urgiis-scoped-ok",
          startedAt: T0 + 150_000,
          allowRepublish: true,
          requirePublished: true,
        });

        expect(scopedOkClaim?.attempts).toBe(4);

        yield* recordAttemptPublished({
          source: "urgiis",
          day,
          runId: "cf-urgiis-scoped-ok",
          completedAt: T0 + 170_000,
          requirePublished: true,
        });

        const afterScopedOk = yield* listSourceDays(day);
        expect(afterScopedOk[0]).toMatchObject({
          source: "urgiis",
          attempts: 4,
          published: true,
          validationRejected: false,
          lastCompletedAt: T0 + 170_000,
          lastRunId: "cf-urgiis-scoped-ok",
          lastError: null,
        });
      }),
    );
  });
});
