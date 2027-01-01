import { PgliteClient } from "@effect/sql-pglite";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { describe, expect, test } from "bun:test";
import { ConfigProvider, Deferred, Effect, Fiber, Option, Schema } from "effect";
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
import { sendOpsWebhook } from "../telemetry/ops-webhook.ts";
import { runSourceDailyIngestion } from "./census-driver.ts";
import { containerChunkRunner } from "./container-client.ts";
import { IngestionDay } from "./contracts.ts";
import { HANDOFF_SNAPSHOTS_LIFECYCLE_RULES } from "./handoff-bucket.ts";
import type { HandoffBucket } from "./handoff-store.ts";
import { CHECKPOINT_RESUME_ERROR, EXTERNAL_FAILURE_ALERT_THRESHOLD } from "./schedule.ts";
import {
  checkAndReportSystemicOutage,
  hashSystemicError,
  normalizeSystemicError,
  SYSTEMIC_OUTAGE_ALERT_PREFIX,
  SYSTEMIC_OUTAGE_WINDOW_MS,
  systemicOutageAlertKey,
  type SystemicOutageWebhookPayload,
} from "./systemic-outage.ts";
import { useIngestionTestClock } from "./ingestion-clock-test-fixtures.ts";

useIngestionTestClock();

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
    delete: (keys) =>
      Effect.sync(() => {
        const list = Schema.is(Schema.String)(keys) ? [keys] : keys;

        for (const k of list) objects.delete(k);
      }),
  };

  return { bucket, objects };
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
  test("normalizes source names, URLs, timestamps, ray IDs, run IDs, and numbers while preserving HTTP/status codes and full hash fidelity", () => {
    const a = normalizeSystemicError(
      "Container returned HTTP 503: Failed fetching https://yard-a.example.com/inv?page=1 (row52 cf-row52-2026-12-28-1766965000123 on pool-large-1 at 2026-12-28T23:15:42.123Z, cf-ray=9a1b2c3d4e5f6789-IAD, id 550e8400-e29b-41d4-a716-446655440000): Service not found: Stage after 12450ms",
    );

    const b = normalizeSystemicError(
      "Container returned HTTP 503: Failed fetching https://yard-b.example.org/cars?yard=99 (gopullit cf-gopullit-2026-12-28-1766965099999 on pool-0 at 2026-12-28T23:19:01.987Z, cf-ray=1122334455667788-ORD, id 11111111-2222-3333-4444-555555555555): Service not found: Stage after 980ms",
    );

    expect(a).toBe(b);
    expect(a).toContain("http 503");
    expect(a).toContain("<url>");
    expect(a).toContain("service not found: stage");
    expect(hashSystemicError(a)).toBe(hashSystemicError(b));

    const status503 = normalizeSystemicError("Upstream request failed with status 503");
    const status500 = normalizeSystemicError("Upstream request failed with status 500");

    expect(status503).toContain("status 503");
    expect(status500).toContain("status 500");
    expect(status503).not.toBe(status500);

    for (const [err403, err500] of [
      ["Provider returned status code 403", "Provider returned status code 500"],
      ["Upstream received 403 from yard", "Upstream received 500 from yard"],
      ["Chunk failed with error: 403", "Chunk failed with error: 500"],
      ["Upstream request blocked (403)", "Upstream request blocked (500)"],
    ] as const) {
      const n403 = normalizeSystemicError(err403);
      const n500 = normalizeSystemicError(err500);

      expect(n403).toContain("403");
      expect(n500).toContain("500");
      expect(n403).not.toBe(n500);
    }

    expect(normalizeSystemicError("Provider received 150 vehicles")).toBe(
      "provider received <num> vehicles",
    );

    // Distinct errors sharing their first 240 chars must NOT collide in hashSystemicError.
    const sharedPrefix = "Container returned HTTP 503: " + "x".repeat(250);
    const longA = normalizeSystemicError(`${sharedPrefix} root cause alpha`);
    const longB = normalizeSystemicError(`${sharedPrefix} root cause beta`);

    expect(longA).not.toBe(longB);
    expect(hashSystemicError(longA)).not.toBe(hashSystemicError(longB));
  });

  test("alerts ONCE on the 10th distinct failing source within 30m, stays silent at 9, and deduplicates 11th across fresh isolates", async () => {
    const memory = makeMemoryBucket();
    const emitted: SystemicOutageWebhookPayload[] = [];
    const isolate1Keys = new Set<string>();
    const isolate2Keys = new Set<string>();

    await runDb(
      Effect.gen(function* () {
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

              return true;
            }),
          reportedKeys: isolate1Keys,
        });

        expect(alertedAtNine).toBe(false);
        expect(emitted).toHaveLength(0);
        expect(memory.objects.size).toBe(0);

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

              return true;
            }),
          reportedKeys: isolate1Keys,
        });

        expect(alertedAtTen).toBe(true);
        expect(emitted).toHaveLength(1);
        expect(emitted[0]?.event).toBe("ingestion.systemic_outage");
        expect(emitted[0]?.data.day).toBe(DAY);
        expect(emitted[0]?.data.count).toBe(10);
        expect(emitted[0]?.data.windowMinutes).toBe(30);
        expect(emitted[0]?.data.sampleSources).toHaveLength(10);
        expect(emitted[0]?.key).toBe(`${DAY}:${emitted[0]?.data.errorHash}`);
        expect(
          memory.objects.has(systemicOutageAlertKey(DAY, emitted[0]?.data.errorHash ?? "")),
        ).toBe(true);

        const eleventhSource = SAMPLE_SOURCES[10];

        if (eleventhSource === undefined) throw new Error("Missing 11th source");

        const eleventhError = `Container returned HTTP 503: Ingestion container Durable Object failed (${eleventhSource} cf-${eleventhSource}-${DAY}-${NOW_MS + 1000}): Error: Service not found: Stage`;

        yield* seedFailedSource(eleventhSource, eleventhError, NOW_MS + 1000);

        const alertedAtEleven = yield* checkAndReportSystemicOutage({
          day: DAY,
          source: eleventhSource,
          error: eleventhError,
          nowMs: NOW_MS + 1000,
          bucket: memory.bucket,
          emitWebhook: (payload) =>
            Effect.sync(() => {
              emitted.push(payload);

              return true;
            }),
          reportedKeys: isolate2Keys,
        });

        expect(alertedAtEleven).toBe(false);
        expect(emitted).toHaveLength(1);
      }),
    );
  });

  test("rolls back R2 dedupe marker on webhook HTTP 500 or network error and retries cleanly on next failure", async () => {
    const memory = makeMemoryBucket();
    const reportedKeys = new Set<string>();
    const webhookStatuses: Array<number | "throw"> = [500, "throw", 202];
    let deliveryAttempts = 0;

    const transport: typeof fetch = Object.assign(
      async () => {
        const next = webhookStatuses[deliveryAttempts] ?? 202;
        deliveryAttempts += 1;

        if (next === "throw") throw new Error("relay unreachable");

        return new Response("body", { status: next });
      },
      { preconnect: fetch.preconnect },
    );

    const webhookConfig = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        JUNKYARD_OPS_WEBHOOK_URL: "https://relay.t3.codes/webhooks/test",
        JUNKYARD_OPS_WEBHOOK_SECRET: "secret",
      }),
    );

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

        const runCheck = (source: IngestionSource, nowMs: number) =>
          checkAndReportSystemicOutage({
            day: DAY,
            source,
            error: "Container returned HTTP 503: Service not found: Stage",
            nowMs,
            bucket: memory.bucket,
            emitWebhook: (input) =>
              sendOpsWebhook(input, transport).pipe(Effect.provide(webhookConfig)),
            reportedKeys,
          });

        // Attempt 1: webhook returns HTTP 500 -> marker deleted, not cached in reportedKeys.
        expect(yield* runCheck("ipullupull", NOW_MS)).toBe(false);
        expect(memory.objects.size).toBe(0);
        expect(reportedKeys.size).toBe(0);

        // Attempt 2: webhook throws network error -> marker deleted, not cached in reportedKeys.
        yield* seedFailedSource(
          "upullitwa",
          "Container returned HTTP 503: Service not found: Stage",
          NOW_MS + 1_000,
        );
        expect(yield* runCheck("upullitwa", NOW_MS + 1_000)).toBe(false);
        expect(memory.objects.size).toBe(0);
        expect(reportedKeys.size).toBe(0);

        // Attempt 3: webhook recovers with HTTP 202 -> delivered once, marker persisted and cached.
        yield* seedFailedSource(
          "partsgalore",
          "Container returned HTTP 503: Service not found: Stage",
          NOW_MS + 2_000,
        );
        expect(yield* runCheck("partsgalore", NOW_MS + 2_000)).toBe(true);
        expect(memory.objects.size).toBe(1);
        expect(reportedKeys.size).toBe(1);
        expect(deliveryAttempts).toBe(3);

        // Attempt 4: subsequent failure is deduplicated and does not call webhook again.
        expect(yield* runCheck("rtp", NOW_MS + 3_000)).toBe(false);
        expect(deliveryAttempts).toBe(3);
      }),
    );
  });

  test("concurrent lanes do not poison reportedKeys when in-flight webhook fails, and interruption mid-webhook cleans up R2 marker", async () => {
    const memory = makeMemoryBucket();
    const reportedKeys = new Set<string>();
    let webhookCalls = 0;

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

        // Case 1: Lane A claims R2 marker and stalls inside failing webhook while Lane B overlaps.
        const laneAEntered = yield* Deferred.make<void>();
        const releaseLaneA = yield* Deferred.make<void>();

        const laneAFiber = yield* checkAndReportSystemicOutage({
          day: DAY,
          source: "ipullupull",
          error: "Container returned HTTP 503: Service not found: Stage",
          nowMs: NOW_MS,
          bucket: memory.bucket,
          reportedKeys,
          emitWebhook: () =>
            Effect.gen(function* () {
              webhookCalls += 1;
              yield* Deferred.succeed(laneAEntered, undefined);
              yield* Deferred.await(releaseLaneA);

              return false;
            }),
        }).pipe(Effect.forkChild);

        yield* Deferred.await(laneAEntered);
        expect(memory.objects.size).toBe(1);

        // Lane B observes written === null while Lane A is in flight; must NOT poison reportedKeys.
        const laneBResult = yield* checkAndReportSystemicOutage({
          day: DAY,
          source: "upullitwa",
          error: "Container returned HTTP 503: Service not found: Stage",
          nowMs: NOW_MS + 100,
          bucket: memory.bucket,
          reportedKeys,
          emitWebhook: () => Effect.succeed(true),
        });

        expect(laneBResult).toBe(false);
        expect(reportedKeys.size).toBe(0);

        yield* Deferred.succeed(releaseLaneA, undefined);
        expect(yield* Fiber.join(laneAFiber)).toBe(false);
        expect(memory.objects.size).toBe(0);
        expect(reportedKeys.size).toBe(0);

        // Case 2: Interrupt/timeout mid-webhook cleans up R2 marker via Effect.onInterrupt.
        const interruptEntered = yield* Deferred.make<void>();

        const timedOut = yield* checkAndReportSystemicOutage({
          day: DAY,
          source: "partsgalore",
          error: "Container returned HTTP 503: Service not found: Stage",
          nowMs: NOW_MS + 200,
          bucket: memory.bucket,
          reportedKeys,
          emitWebhook: () =>
            Deferred.succeed(interruptEntered, undefined).pipe(Effect.andThen(Effect.never)),
        }).pipe(Effect.timeoutOption("50 millis"));

        expect(Option.isNone(timedOut)).toBe(true);
        expect(memory.objects.size).toBe(0);
        expect(reportedKeys.size).toBe(0);

        // Lane C retries after webhook recovers and delivers once.
        const laneCResult = yield* checkAndReportSystemicOutage({
          day: DAY,
          source: "rtp",
          error: "Container returned HTTP 503: Service not found: Stage",
          nowMs: NOW_MS + 300,
          bucket: memory.bucket,
          reportedKeys,
          emitWebhook: () =>
            Effect.sync(() => {
              webhookCalls += 1;

              return true;
            }),
        });

        expect(laneCResult).toBe(true);
        expect(webhookCalls).toBe(2);
        expect(memory.objects.size).toBe(1);
        expect(reportedKeys.size).toBe(1);
      }),
    );
  });

  test("ignores failures older than 30 minutes, checkpoint resumes, and does not falsely cluster distinct errors", async () => {
    const memory = makeMemoryBucket();
    const emitted: SystemicOutageWebhookPayload[] = [];

    await runDb(
      Effect.gen(function* () {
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

        for (let i = 10; i < 16; i += 1) {
          const otherSource = SAMPLE_SOURCES[i];

          if (otherSource === undefined) throw new Error("Missing sample source");

          yield* seedFailedSource(
            otherSource,
            "Container returned HTTP 500: Upstream JSON parse failure",
            NOW_MS - 30_000,
          );
        }

        for (let i = 16; i < 20; i += 1) {
          const cpSource = SAMPLE_SOURCES[i];

          if (cpSource === undefined) throw new Error("Missing sample source");

          yield* seedFailedSource(cpSource, CHECKPOINT_RESUME_ERROR, NOW_MS - 10_000);
        }

        const stageAlerted = yield* checkAndReportSystemicOutage({
          day: DAY,
          source: "pullnsave",
          error: "Container returned HTTP 503: Service not found: Stage",
          nowMs: NOW_MS,
          bucket: memory.bucket,
          emitWebhook: (p) =>
            Effect.sync(() => {
              emitted.push(p);

              return true;
            }),
        });

        const jsonAlerted = yield* checkAndReportSystemicOutage({
          day: DAY,
          source: "upullitwa",
          error: "Container returned HTTP 500: Upstream JSON parse failure",
          nowMs: NOW_MS,
          bucket: memory.bucket,
          emitWebhook: (p) =>
            Effect.sync(() => {
              emitted.push(p);

              return true;
            }),
        });

        expect(stageAlerted).toBe(false);
        expect(jsonAlerted).toBe(false);
        expect(emitted).toHaveLength(0);
      }),
    );
  });

  test("fails open when R2 put fails, registers lifecycle rule, and runs onAttemptFailure after onTerminalFailure", async () => {
    const lifecycleRule = HANDOFF_SNAPSHOTS_LIFECYCLE_RULES.find(
      (rule) => rule.prefix === SYSTEMIC_OUTAGE_ALERT_PREFIX,
    );

    expect(lifecycleRule).toBeDefined();

    const failingBucket = makeMemoryBucket({ failPut: true });
    const callOrder: string[] = [];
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

        // Pre-seed aero at EXTERNAL_FAILURE_ALERT_THRESHOLD - 1 so an external 3rd
        // failure triggers BOTH onTerminalFailure and onAttemptFailure in order.
        yield* sql`INSERT INTO inventory.ingestion_source_day(
            source, day, attempts, failed_attempts, published, validation_rejected,
            last_started_at, last_completed_at, last_run_id, last_error
          )
          VALUES (
            'aero', ${today}::date, ${EXTERNAL_FAILURE_ALERT_THRESHOLD - 1}, ${EXTERNAL_FAILURE_ALERT_THRESHOLD - 1}, false, false,
            ${nowMs - 8_000_000}, ${nowMs - 7_500_000}, 'prior-aero-fail', 'Earlier failure'
          )`;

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
              'Container returned HTTP 500: {"error":"Upstream site outage 503"}'
            )`;
        }

        const failingRunner = containerChunkRunner(() =>
          Effect.succeed({
            status: 500,
            text: JSON.stringify({ error: "Upstream site outage 503" }),
          }),
        );

        const outcome = yield* runSourceDailyIngestion({
          source: "aero",
          day: today,
          runId: `cf-aero-${today}-${nowMs}`,
          runner: failingRunner,
          onTerminalFailure: () =>
            Effect.sync(() => {
              callOrder.push("terminal");
            }),
          onAttemptFailure: (failure) =>
            Effect.gen(function* () {
              callOrder.push("attempt");

              const r2Fail = yield* checkAndReportSystemicOutage({
                day: failure.day,
                source: failure.source,
                error: failure.error,
                nowMs: failure.failedAt,
                bucket: failingBucket.bucket,
                emitWebhook: () => Effect.succeed(true),
              });

              expect(r2Fail).toBe(false);

              yield* checkAndReportSystemicOutage({
                day: failure.day,
                source: failure.source,
                error: failure.error,
                nowMs: failure.failedAt,
                bucket: memory.bucket,
                emitWebhook: (payload) =>
                  Effect.sync(() => {
                    emitted.push(payload);

                    return true;
                  }),
              });
            }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.asVoid),
        });

        expect(outcome.status).toBe("held");
        expect(callOrder).toEqual(["terminal", "attempt"]);
        expect(emitted).toHaveLength(1);
        expect(emitted[0]?.data.count).toBe(10);
      }).pipe(Effect.provide(PgliteClient.layer())),
    );
  }, 30_000);

  test("still detects systemic infra outages across 10 sources when internal errors leave failed_attempts at 0", async () => {
    const memory = makeMemoryBucket();
    const emitted: SystemicOutageWebhookPayload[] = [];

    const internalError =
      "Container returned HTTP 503: Ingestion container Durable Object failed: Error: Service not found: Stage";

    await runDb(
      Effect.gen(function* () {
        for (let i = 0; i < 10; i += 1) {
          const source = SAMPLE_SOURCES[i];

          if (source === undefined) throw new Error("Missing sample source");

          yield* seedFailedSource(source, internalError, NOW_MS - i * 1_000, {
            failedAttempts: 0,
          });
        }

        const fired = yield* checkAndReportSystemicOutage({
          day: DAY,
          source: SAMPLE_SOURCES[9] ?? "aero",
          error: internalError,
          nowMs: NOW_MS,
          bucket: memory.bucket,
          emitWebhook: (payload) =>
            Effect.sync(() => {
              emitted.push(payload);

              return true;
            }),
        });

        expect(fired).toBe(true);
        expect(emitted).toHaveLength(1);
        expect(emitted[0]?.data.count).toBe(10);
      }),
    );
  });
});
