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
  listSourceLastPublishedAt,
  recordAttemptPublished,
  recordAttemptStart,
  recordAttemptStop,
} from "./day-store.ts";
import { RESUME_DAYS } from "../ingestion-worker.ts";
import {
  CHECKPOINT_RESUME_ERROR,
  formatCheckpointCooldownError,
  formatContainerUnavailableCooldownError,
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

  test("RESUME_DAYS enrolls only the approved five new sources alongside existing entries and listResumableSources detects prior-day checkpoints for all five", async () => {
    expect(RESUME_DAYS).toEqual({
      byot: 1,
      calton: 1,
      central: 1,
      hollanderstores: 1,
      pontiac: 1,
      pyp: 1,
      scotts: 1,
      urgiis: 2,
    });

    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-25");

    const resumable = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* sql`INSERT INTO inventory.ingestion_source_day
          (source, day, attempts, failed_attempts, published, validation_rejected, last_started_at, last_completed_at, last_error)
          VALUES
            ('central', '2026-12-24', 5, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR}),
            ('scotts', '2026-12-24', 3, 0, false, false, 1000, 2000, ${formatCheckpointCooldownError(300_000, "transient")}),
            ('pyp', '2026-12-24', 12, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR}),
            ('byot', '2026-12-24', 9, 0, false, false, 1000, 2000, ${formatCheckpointCooldownError(300_000)}),
            ('pontiac', '2026-12-24', 4, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR}),
            -- Unenrolled source must NOT become resumable (no global switch)
            ('aero', '2026-12-24', 2, 0, false, false, 1000, 2000, ${CHECKPOINT_RESUME_ERROR})`;

        return yield* listResumableSources(day, RESUME_DAYS);
      }),
    );

    expect([...resumable].sort()).toEqual(["byot", "central", "pontiac", "pyp", "scotts"]);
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
