import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { Effect, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createAlertHandoff } from "../migrations/alert-handoff.ts";
import { createAlertInbox } from "../migrations/alert-inbox.ts";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { verifyFromYardPoints } from "../migrations/verify-from-yard-points.ts";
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
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import type { CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { seedSourceCensusBaseline } from "../publication/source.ts";
import { runSourceDailyIngestion } from "./census-driver.ts";
import { HANDOFF_SNAPSHOTS_LIFECYCLE_RULES } from "./handoff-bucket.ts";
import { IngestionDay, type ChunkRequest, type ChunkResponse } from "./contracts.ts";
import {
  handleRecordingUploadRequest,
  MAX_RECORDING_UPLOAD_BYTES,
  parseRecordingSources,
  parseRecordingUploadPath,
  type StreamingRecordingBucket,
} from "./recordings.ts";
import { useIngestionTestClock } from "./ingestion-clock-test-fixtures.ts";

useIngestionTestClock();

describe("INGESTION_RECORDING_SOURCES toggle, R2 lifecycle, and PUT /internal/recordings/*", () => {
  test("parses off, wildcard, and explicit comma-separated recording allowlists", () => {
    expect(parseRecordingSources(undefined).size).toBe(0);
    expect(parseRecordingSources("").size).toBe(0);

    const wildcard = parseRecordingSources("*");
    expect(wildcard.has("bigd")).toBe(true);
    expect(wildcard.has("pickers")).toBe(true);
    expect(wildcard.size).toBeGreaterThan(80);

    const explicit = parseRecordingSources("bigd, pickers, unknown-source");
    expect([...explicit].sort()).toEqual(["bigd", "pickers"]);
  });

  test("HandoffSnapshots lifecycle rules expire recordings/v1/ after 7 days", () => {
    const rule = HANDOFF_SNAPSHOTS_LIFECYCLE_RULES.find(
      (entry) => entry.id === "expire-recordings",
    );

    expect(rule).toEqual({
      id: "expire-recordings",
      prefix: "recordings/v1/",
      deleteObjectsTransition: {
        condition: { type: "Age", maxAge: 60 * 60 * 24 * 7 },
      },
    });
  });

  test("validates .rec key regex, Content-Length <= 16 MiB, authorization, and streams directly into R2", async () => {
    const validKey =
      "recordings/v1/2026-12-27/hollanderstores/cf-hollanderstores-2026-12-27-1/chunk-0001.rec";

    expect(parseRecordingUploadPath(`/internal/recordings/${validKey}`)).toBe(validKey);
    expect(
      parseRecordingUploadPath("/internal/recordings/recordings/v1/2026-12-27/bigd/../x.rec"),
    ).toBeNull();
    expect(
      parseRecordingUploadPath("/internal/recordings/progress/v2/2026-12-27/bigd.json"),
    ).toBeNull();

    const received: Array<{
      readonly key: string;
      readonly contentLength: number;
      readonly contentType: string | undefined;
      readonly body: Uint8Array;
    }> = [];

    const streamingBucket: StreamingRecordingBucket = {
      put: (key, value, options) =>
        Stream.runCollect(value).pipe(
          Effect.map((chunks) => {
            const total = chunks.reduce((acc, item) => acc + item.byteLength, 0);
            const merged = new Uint8Array(total);
            let offset = 0;

            for (const item of chunks) {
              merged.set(item, offset);
              offset += item.byteLength;
            }

            received.push({
              key,
              contentLength: options.contentLength,
              contentType: options.httpMetadata?.contentType,
              body: merged,
            });

            return { key };
          }),
        ),
    };

    const payload = new Uint8Array([0x00, 0x00, 0x00, 0x02, 0x7b, 0x7d]);

    expect(
      (
        await Effect.runPromise(
          handleRecordingUploadRequest({
            authorized: false,
            pathname: `/internal/recordings/${validKey}`,
            contentLengthHeader: String(payload.byteLength),
            stream: Stream.make(payload),
            bucket: streamingBucket,
          }),
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await Effect.runPromise(
          handleRecordingUploadRequest({
            authorized: true,
            pathname: "/internal/recordings/not-allowed/key.rec",
            contentLengthHeader: String(payload.byteLength),
            stream: Stream.make(payload),
            bucket: streamingBucket,
          }),
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await Effect.runPromise(
          handleRecordingUploadRequest({
            authorized: true,
            pathname: `/internal/recordings/${validKey}`,
            contentLengthHeader: undefined,
            stream: Stream.make(payload),
            bucket: streamingBucket,
          }),
        )
      ).status,
    ).toBe(411);

    expect(
      (
        await Effect.runPromise(
          handleRecordingUploadRequest({
            authorized: true,
            pathname: `/internal/recordings/${validKey}`,
            contentLengthHeader: String(MAX_RECORDING_UPLOAD_BYTES + 1),
            stream: Stream.make(payload),
            bucket: streamingBucket,
          }),
        )
      ).status,
    ).toBe(413);

    const okRes = await Effect.runPromise(
      handleRecordingUploadRequest({
        authorized: true,
        pathname: `/internal/recordings/${validKey}`,
        contentLengthHeader: String(payload.byteLength),
        stream: Stream.make(payload.subarray(0, 3), payload.subarray(3)),
        bucket: streamingBucket,
      }),
    );

    expect(okRes.status).toBe(204);
    expect(received).toHaveLength(1);
    expect(received[0]?.key).toBe(validKey);
    expect(received[0]?.contentLength).toBe(payload.byteLength);
    expect(received[0]?.contentType).toBe("application/octet-stream");
    expect([...(received[0]?.body ?? [])]).toEqual([...payload]);
  });

  test("runSourceDailyIngestion passes incrementing recording.chunkSeq when recordingEnabled is true", async () => {
    const today = Schema.decodeUnknownSync(IngestionDay)(new Date().toISOString().slice(0, 10));
    const now = Date.now();

    const setupDb = Effect.gen(function* () {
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

    const yard: CensusYard = {
      source: "speedys",
      code: "main",
      name: "Speedys Main",
      operator: null,
      address: null,
      city: "Dayton",
      state: "OH",
      postalCode: null,
      lat: 39.75,
      lng: -84.19,
      websiteUrl: null,
      phone: null,
      email: null,
    };

    const vehicle: CensusVehicle = {
      source: "speedys",
      year: 2019,
      make: "Honda",
      model: "Civic",
      vin: "1HGCM82633A000101",
      locationCode: "main",
      locationName: "Speedys Main",
      locationCity: "Dayton",
      state: "Ohio",
      stateAbbr: "OH",
      lat: 39.75,
      lng: -84.19,
      color: "Silver",
      stockNumber: null,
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
      availableDate: today,
    };

    const seenRecordingRequests: Array<ChunkRequest["recording"]> = [];
    let chunkIndex = 0;

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* setupDb;
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true, repeat('a', 64), 12, 0, 0, 0)`;
        yield* sql`INSERT INTO inventory.source_pause VALUES(true, ${now - 60_000}, '[]'::jsonb, '[]'::jsonb)`;
        yield* sql`INSERT INTO alerts.transfer_generation VALUES(true, 'gen-1', 'auth-1', 'dep-1', 10, 10, 0, 0)`;

        yield* seedSourceCensusBaseline({
          source: "speedys",
          runId: "baseline-0",
          publishedAt: now - 86_400_000,
          accepted: 1,
          sha256: "b".repeat(64),
          yards: [{ code: "main", accepted: 1 }],
        });

        const outcome = yield* runSourceDailyIngestion({
          source: "speedys",
          day: today,
          runId: `cf-speedys-${today}-rec`,
          recordingEnabled: true,
          runner: {
            runChunk: (request) => {
              seenRecordingRequests.push(request.recording);
              chunkIndex += 1;

              if (chunkIndex === 1) {
                return Effect.succeed({
                  source: "speedys",
                  status: "paused",
                  terminal: false,
                  cursor: { page: 1 },
                  pagesProcessed: 1,
                  raw: 0,
                  processed: 0,
                  rejected: 0,
                  duplicateVehicles: 0,
                  vehicles: [],
                  yards: [],
                  observedVins: [],
                  errors: [],
                } satisfies ChunkResponse);
              }

              return Effect.succeed({
                source: "speedys",
                status: "complete",
                terminal: true,
                cursor: { page: 2, complete: true },
                pagesProcessed: 1,
                raw: 1,
                processed: 1,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [vehicle],
                yards: [yard],
                observedVins: [{ vin: vehicle.vin, locationCode: yard.code }],
                errors: [],
              } satisfies ChunkResponse);
            },
          },
        });

        expect(outcome.status).toBe("published");
      }).pipe(Effect.provide(PgliteClient.layer())),
    );

    expect(seenRecordingRequests).toEqual([
      { enabled: true, chunkSeq: 1 },
      { enabled: true, chunkSeq: 2 },
    ]);
  }, 30_000);
});
