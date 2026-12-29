import { PgliteClient } from "@effect/sql-pglite";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { addIngestionSourceDayFailedAttempts } from "../migrations/ingestion-source-day-failed-attempts.ts";
import { createIngestionSourceDay } from "../migrations/ingestion-source-day.ts";
import { createInventory } from "../migrations/inventory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { seedSourceCensusBaseline } from "../publication/baseline.ts";
import { runSourceDailyIngestion } from "./census-driver.ts";
import { containerChunkRunner } from "./container-client.ts";
import { IngestionDay } from "./contracts.ts";
import { HANDOFF_SNAPSHOTS_LIFECYCLE_RULES } from "./handoff-bucket.ts";
import type { HandoffBucket } from "./handoff-store.ts";
import { CHECKPOINT_RESUME_ERROR } from "./schedule.ts";
import {
  checkAndReportSystemicOutage,
  detectSystemicOutageCluster,
  hashSystemicError,
  normalizeSystemicError,
  SYSTEMIC_OUTAGE_ALERT_PREFIX,
  SYSTEMIC_OUTAGE_WINDOW_MS,
  systemicOutageAlertKey,
  type SystemicOutageWebhookPayload,
} from "./systemic-outage.ts";

const DAY = Schema.decodeUnknownSync(IngestionDay)("2026-12-28");
const NOW_MS = Date.parse("2026-12-28T23:30:00.000Z");

const SAMPLE_SOURCES: readonly IngestionSource[] = [
  "row52",
  "pyp",
  "autorecycler",
  "pullapart",
  "gopullit",
  "pullnsave",
  "tearapart",
  "wrenchapart",
  "upullrparts",
  "ipullupull",
  "upullitwa",
  "partsgalore",
  "rtp",
  "nvpap",
  "pontiac",
  "aero",
  "chesterfield",
  "utpap",
  "tritown",
  "speedys",
];

function makeMemoryBucket(options?: { readonly failPut?: boolean }) {
  const objects = new Map<string, string>();
  let putCalls = 0;

  const bucket: HandoffBucket = {
    put: (key, value, putOptions) =>
      Effect.suspend(() => {
        putCalls += 1;

        if (options?.failPut) {
          return Effect.fail(new Error("R2 unavailable"));
        }

        if (putOptions?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) {
          return Effect.succeed(null);
        }

        const serialized = Schema.is(Schema.String)(value)
          ? value
          : new TextDecoder().decode(value);

        objects.set(key, serialized);

        return Effect.succeed({ key, etag: `etag-${putCalls}` });
      }),
    get: (key) =>
      Effect.sync(() => {
        const stored = objects.get(key);

        if (stored === undefined) return null;

        return {
          etag: "etag-1",
          text: () => Effect.succeed(stored),
        };
      }),
  };

  return { bucket, objects, getPutCalls: () => putCalls };
}

const runDb = <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* createInventory;
      yield* createIngestionSourceDay;
      yield* addIngestionSourceDayFailedAttempts;

      return yield* eff;
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

const seedFailedSource = (
  source: IngestionSource,
  error: string,
  completedAt: number,
  options?: { readonly failedAttempts?: number; readonly published?: boolean },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const failedAttempts = options?.failedAttempts ?? 1;
    const published = options?.published ?? false;

    yield* sql`INSERT INTO inventory.ingestion_source_day(
        source, day, attempts, failed_attempts, published, validation_rejected,
        last_started_at, last_completed_at, last_run_id, last_error
      )
      VALUES (
        ${source}, ${DAY}::date, ${failedAttempts}, ${failedAttempts}, ${published}, false,
        ${completedAt - 5_000}, ${completedAt}, ${`cf-${source}-${DAY}-${completedAt}`}, ${error}
      )
      ON CONFLICT (source, day) DO UPDATE SET
        attempts = EXCLUDED.attempts,
        failed_attempts = EXCLUDED.failed_attempts,
        published = EXCLUDED.published,
        last_started_at = EXCLUDED.last_started_at,
        last_completed_at = EXCLUDED.last_completed_at,
        last_run_id = EXCLUDED.last_run_id,
        last_error = EXCLUDED.last_error`;
  });

describe("systemic outage normalization and clustering", () => {
  test("normalizes source names, timestamps, ray IDs, run IDs, slots, UUIDs, and numbers while preserving HTTP status codes", () => {
    const a = normalizeSystemicError(
      "Container returned HTTP 503: Ingestion container Durable Object failed (row52 cf-row52-2026-12-28-1766965000123 on pool-large-1 at 2026-12-28T23:15:42.123Z, cf-ray=9a1b2c3d4e5f6789-IAD, id 550e8400-e29b-41d4-a716-446655440000): Service not found: Stage after 12450ms",
      "row52",
    );

    const b = normalizeSystemicError(
      "Container returned HTTP 503: Ingestion container Durable Object failed (gopullit cf-gopullit-2026-12-28-1766965099999 on pool-0 at 2026-12-28T23:19:01.987Z, cf-ray=1122334455667788-ORD, id 11111111-2222-3333-4444-555555555555): Service not found: Stage after 980ms",
      "gopullit",
    );

    expect(a).toBe(b);
    expect(a).toContain("http 503");
    expect(a).toContain("service not found: stage");
    expect(hashSystemicError(a)).toBe(hashSystemicError(b));

    const httpWorkerA = normalizeSystemicError(
      "HTTP worker (cf-placement=local-IAD, cf-ray=abcdef1234567890-IAD) returned HTTP 503: Upstream timeout [HTTP worker: cf-placement=local-IAD, cf-ray=abcdef1234567890-IAD]",
      "partsgalore",
    );

    const httpWorkerB = normalizeSystemicError(
      "HTTP worker (cf-placement=remote-ORD, cf-ray=9988776655443322-ORD) returned HTTP 503: Upstream timeout [HTTP worker: cf-placement=remote-ORD, cf-ray=9988776655443322-ORD]",
      "speedys",
    );

    expect(httpWorkerA).toBe(httpWorkerB);

    const status500 = normalizeSystemicError(
      "Container returned HTTP 500: Unexpected token in JSON",
      "row52",
    );

    const status403 = normalizeSystemicError("Container returned HTTP 403: Access denied", "row52");

    expect(a).not.toBe(status500);
    expect(status500).not.toBe(status403);
  });

  test("alerts ONCE on the 10th distinct failing source within 30m, stays silent at 9, and deduplicates 11th across fresh isolates", async () => {
    const memory = makeMemoryBucket();
    const emitted: SystemicOutageWebhookPayload[] = [];
    const isolate1Keys = new Set<string>();
    const isolate2Keys = new Set<string>();

    await runDb(
      Effect.gen(function* () {
        // Seed 9 failing sources with per-source/per-run/per-ray noise around the same root error.
        for (let i = 0; i < 9; i += 1) {
          const source = SAMPLE_SOURCES[i];

          if (source === undefined) throw new Error("Missing sample source");

          const error = `Container returned HTTP 503: Ingestion container Durable Object failed (${source} cf-${source}-${DAY}-${NOW_MS - i * 1000}): Error: Service not found: Stage`;

          yield* seedFailedSource(source, error, NOW_MS - i * 60_000);
        }

        const ninthSource = SAMPLE_SOURCES[8];

        if (ninthSource === undefined) throw new Error("Missing 9th source");

        const alertedAtNine = yield* checkAndReportSystemicOutage({
          day: DAY,
          source: ninthSource,
          error: `Container returned HTTP 503: Ingestion container Durable Object failed (${ninthSource} cf-${ninthSource}-${DAY}-${NOW_MS}): Error: Service not found: Stage`,
          nowMs: NOW_MS,
          bucket: memory.bucket,
          emitWebhook: (payload) =>
            Effect.sync(() => {
              emitted.push(payload);
            }),
          reportedKeys: isolate1Keys,
        });

        expect(alertedAtNine).toBe(false);
        expect(emitted).toHaveLength(0);
        expect(memory.objects.size).toBe(0);

        // 10th distinct failing source triggers exactly ONE immediate alert.
        const tenthSource = SAMPLE_SOURCES[9];

        if (tenthSource === undefined) throw new Error("Missing 10th source");

        const tenthError = `Container returned HTTP 503: Ingestion container Durable Object failed (${tenthSource} cf-${tenthSource}-${DAY}-${NOW_MS}): Error: Service not found: Stage`;

        yield* seedFailedSource(tenthSource, tenthError, NOW_MS);

        const alertedAtTen = yield* checkAndReportSystemicOutage({
          day: DAY,
          source: tenthSource,
          error: tenthError,
          nowMs: NOW_MS,
          bucket: memory.bucket,
          emitWebhook: (payload) =>
            Effect.sync(() => {
              emitted.push(payload);
            }),
          reportedKeys: isolate1Keys,
        });

        expect(alertedAtTen).toBe(true);
        expect(emitted).toHaveLength(1);
        expect(emitted[0]?.event).toBe("ingestion.systemic_outage");
        expect(emitted[0]?.data.day).toBe(DAY);
        expect(emitted[0]?.data.count).toBe(10);
        expect(emitted[0]?.data.windowMinutes).toBe(30);
        expect(emitted[0]?.data.normalizedError).toContain("service not found: stage");
        expect(emitted[0]?.data.sampleSources).toHaveLength(10);
        expect(emitted[0]?.key).toBe(`${DAY}:${emitted[0]?.data.errorHash}`);
        expect(
          memory.objects.has(systemicOutageAlertKey(DAY, emitted[0]?.data.errorHash ?? "")),
        ).toBe(true);

        // 11th distinct failing source on a FRESH isolate (empty reportedKeys) is deduped by R2 conditional put.
        const eleventhSource = SAMPLE_SOURCES[10];

        if (eleventhSource === undefined) throw new Error("Missing 11th source");

        const eleventhError = `Container returned HTTP 503: Ingestion container Durable Object failed (${eleventhSource} cf-${eleventhSource}-${DAY}-${NOW_MS + 1000}): Error: Service not found: Stage`;

        yield* seedFailedSource(eleventhSource, eleventhError, NOW_MS + 1000);

        const alertedAtElevenFreshIsolate = yield* checkAndReportSystemicOutage({
          day: DAY,
          source: eleventhSource,
          error: eleventhError,
          nowMs: NOW_MS + 1000,
          bucket: memory.bucket,
          emitWebhook: (payload) =>
            Effect.sync(() => {
              emitted.push(payload);
            }),
          reportedKeys: isolate2Keys,
        });

        expect(alertedAtElevenFreshIsolate).toBe(false);
        expect(emitted).toHaveLength(1);
      }),
    );
  });

  test("ignores failures older than 30 minutes, checkpoint resumes, and does not falsely cluster distinct errors", async () => {
    await runDb(
      Effect.gen(function* () {
        // 5 failures older than 30m + 5 failures within 30m => only 5 recent (< 10) => no alert.
        for (let i = 0; i < 5; i += 1) {
          const oldSource = SAMPLE_SOURCES[i];
          const recentSource = SAMPLE_SOURCES[i + 5];

          if (oldSource === undefined || recentSource === undefined) {
            throw new Error("Missing sample source");
          }

          yield* seedFailedSource(
            oldSource,
            "Container returned HTTP 503: Service not found: Stage",
            NOW_MS - SYSTEMIC_OUTAGE_WINDOW_MS - 60_000,
          );

          yield* seedFailedSource(
            recentSource,
            "Container returned HTTP 503: Service not found: Stage",
            NOW_MS - 60_000,
          );
        }

        // 6 additional recent failures with a DIFFERENT root error must not cluster with HTTP 503 Stage.
        for (let i = 10; i < 16; i += 1) {
          const otherSource = SAMPLE_SOURCES[i];

          if (otherSource === undefined) throw new Error("Missing sample source");

          yield* seedFailedSource(
            otherSource,
            "Container returned HTTP 500: Upstream JSON parse failure",
            NOW_MS - 30_000,
          );
        }

        // Checkpoint resume rows must be ignored even if failed_attempts > 0.
        for (let i = 16; i < 20; i += 1) {
          const cpSource = SAMPLE_SOURCES[i];

          if (cpSource === undefined) throw new Error("Missing sample source");

          yield* seedFailedSource(cpSource, CHECKPOINT_RESUME_ERROR, NOW_MS - 10_000);
        }

        const stageCluster = yield* detectSystemicOutageCluster({
          day: DAY,
          source: "pullnsave",
          error: "Container returned HTTP 503: Service not found: Stage",
          nowMs: NOW_MS,
        });

        expect(stageCluster).toBeNull();

        const jsonCluster = yield* detectSystemicOutageCluster({
          day: DAY,
          source: "upullitwa",
          error: "Container returned HTTP 500: Upstream JSON parse failure",
          nowMs: NOW_MS,
        });

        expect(jsonCluster).toBeNull();
      }),
    );
  });

  test("fails open when R2 dedup write or webhook delivery fails and registers a 7-day lifecycle rule", async () => {
    const lifecycleRule = HANDOFF_SNAPSHOTS_LIFECYCLE_RULES.find(
      (rule) => rule.prefix === SYSTEMIC_OUTAGE_ALERT_PREFIX,
    );

    expect(lifecycleRule).toBeDefined();

    const failingBucket = makeMemoryBucket({ failPut: true });

    await runDb(
      Effect.gen(function* () {
        for (let i = 0; i < 10; i += 1) {
          const source = SAMPLE_SOURCES[i];

          if (source === undefined) throw new Error("Missing sample source");

          yield* seedFailedSource(
            source,
            "Container returned HTTP 503: Service not found: Stage",
            NOW_MS - i * 1_000,
          );
        }

        // R2 put error must fail open and return false without throwing.
        const r2FailedResult = yield* checkAndReportSystemicOutage({
          day: DAY,
          source: "row52",
          error: "Container returned HTTP 503: Service not found: Stage",
          nowMs: NOW_MS,
          bucket: failingBucket.bucket,
          emitWebhook: () => Effect.void,
        });

        expect(r2FailedResult).toBe(false);

        // Webhook throw must also fail open without crashing the tick.
        const okBucket = makeMemoryBucket();

        const webhookFailedResult = yield* checkAndReportSystemicOutage({
          day: DAY,
          source: "row52",
          error: "Container returned HTTP 503: Service not found: Stage",
          nowMs: NOW_MS,
          bucket: okBucket.bucket,
          emitWebhook: () => Effect.die(new Error("webhook transport exploded")),
        });

        expect(webhookFailedResult).toBe(false);
      }),
    );
  });

  test("runSourceDailyIngestion triggers onAttemptFailure on 10th source failure and stays fail-open if hook defects", async () => {
    const emitted: SystemicOutageWebhookPayload[] = [];
    const memory = makeMemoryBucket();
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const nowMs = Date.now();

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createInventory;
        yield* createCrawlerPublication;
        yield* createAcceptedCensusBaseline;
        yield* addPublicationClock;
        yield* createSourceCensus;
        yield* createSourcePause;
        yield* createIngestionSourceDay;
        yield* addIngestionSourceDayFailedAttempts;
        yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
          VALUES(true, 1000, '[]'::jsonb, '[]'::jsonb, 'native')`;

        yield* seedSourceCensusBaseline({
          source: "aero",
          runId: "previous-aero",
          publishedAt: nowMs - 86_400_000,
          accepted: 100,
          sha256: "a".repeat(64),
          yards: [{ code: "chicago", accepted: 100 }],
        });

        for (let i = 0; i < 9; i += 1) {
          const source = SAMPLE_SOURCES[i];

          if (source === undefined) throw new Error("Missing sample source");

          yield* sql`INSERT INTO inventory.ingestion_source_day(
              source, day, attempts, failed_attempts, published, validation_rejected,
              last_started_at, last_completed_at, last_run_id, last_error
            )
            VALUES (
              ${source}, ${today}::date, 1, 1, false, false,
              ${nowMs - 65_000}, ${nowMs - 60_000}, ${`cf-${source}-${today}-${nowMs - 60_000}`},
              'Container returned HTTP 503: Ingestion container Durable Object failed: Error: Service not found: Stage'
            )`;
        }

        const failingRunner = containerChunkRunner(() =>
          Effect.succeed({
            status: 503,
            text: "Ingestion container Durable Object failed: Error: Service not found: Stage",
          }),
        );

        const outcome = yield* runSourceDailyIngestion({
          source: "aero",
          day: today,
          runId: `cf-aero-${today}-${nowMs}`,
          runner: failingRunner,
          onAttemptFailure: (failure) =>
            checkAndReportSystemicOutage({
              day: failure.day,
              source: failure.source,
              error: failure.error,
              nowMs: failure.failedAt,
              bucket: memory.bucket,
              emitWebhook: (payload) =>
                Effect.sync(() => {
                  emitted.push(payload);
                }),
            }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.asVoid),
        });

        expect(outcome.status).toBe("held");
        expect(emitted).toHaveLength(1);
        expect(emitted[0]?.event).toBe("ingestion.systemic_outage");
        expect(emitted[0]?.data.count).toBe(10);

        // Verify a defecting onAttemptFailure hook still fails open without crashing the attempt.
        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "previous-speedys",
          publishedAt: nowMs - 86_400_000,
          accepted: 50,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 50 }],
        });

        const defectOutcome = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: `cf-speedys-${today}-${nowMs}`,
          runner: failingRunner,
          onAttemptFailure: () => Effect.die(new Error("boom inside alert hook")),
        });

        expect(defectOutcome.status).toBe("held");
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  }, 30_000);
});
