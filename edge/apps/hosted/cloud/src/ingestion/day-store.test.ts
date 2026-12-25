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
  recordAttemptStart,
  recordAttemptStop,
} from "./day-store.ts";
import { RESUME_DAYS } from "../ingestion-worker.ts";
import {
  CHECKPOINT_RESUME_ERROR,
  formatCheckpointCooldownError,
  formatContainerUnavailableCooldownError,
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
