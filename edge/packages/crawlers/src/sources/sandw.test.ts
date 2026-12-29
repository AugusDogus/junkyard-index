import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { SANDW_SOURCE } from "./sandw.ts";

const DAY: IngestionDay = "2026-12-29";

const SandwNativeFixtureSchema = Schema.Struct({
  owner: Schema.String,
  scope: Schema.String,
  opening: Schema.String,
  closing: Schema.String,
});

const decodeFixture = Schema.decodeUnknownSync(Schema.fromJsonString(SandwNativeFixtureSchema));

const sandwNative = decodeFixture(
  gunzipSync(
    readFileSync(
      resolve(
        import.meta.dir,
        "../../../../../src/server/ingestion/sandw-test-fixtures/native.json.gz",
      ),
    ),
  ).toString("utf8"),
);

function makePage(url: string, bodyText: string, contentType: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "sandw",
      day: DAY,
      runId: "sandw-fixture",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": contentType },
      },
    },
    bodyText,
  };
}

function makeRecording(patch?: {
  readonly owner?: string;
  readonly catalog?: string;
  readonly api?: string;
}): RecordedRun {
  return {
    source: "sandw",
    day: DAY,
    runId: "sandw-fixture",
    pages: [
      makePage(
        "https://www.sandwauto.com/locations/u-pull",
        patch?.owner ?? sandwNative.owner,
        "text/html; charset=utf-8",
      ),
      makePage(
        "https://www.sandwauto.com/inventory-search",
        patch?.catalog ?? sandwNative.scope,
        "text/html; charset=utf-8",
      ),
      makePage(
        "https://www.sandwauto.com/api/inventory/vehicles",
        patch?.api ?? sandwNative.opening,
        "application/json; charset=utf-8",
      ),
    ],
  };
}

describe("S&W U-Pull unified-engine source", () => {
  test("replays legacy S&W fixture in 3 single-read requests with exact vehicle mapping", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({ definition: SANDW_SOURCE, recording: makeRecording() }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(3);
    expect(res.vehicles.length).toBeGreaterThanOrEqual(208);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }

    const first = res.vehicles[0]?.vehicle;
    expect(first?.source).toBe("sandw");
    expect(first?.locationCode).toBe("lithonia-upull");
    expect(first?.detailsUrl).toBe("https://www.sandwauto.com/inventory-search");
  });

  test("fails closed on owner change, extra pagination key, or conflicting duplicate VIN", async () => {
    const badOwner = await Effect.runPromise(
      replayRecordedRun({
        definition: SANDW_SOURCE,
        recording: makeRecording({
          owner: sandwNative.owner.replaceAll("Bring Your Own Tools", "Changed Scope"),
        }),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(badOwner.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(badOwner.finalOutcome)) {
      const o = badOwner.finalOutcome.outcomes[0];
      expect(o !== undefined && VerifiedYardOutcomes.$is("KeptYard")(o)).toBe(true);

      if (o !== undefined && VerifiedYardOutcomes.$is("KeptYard")(o)) {
        expect(o.reason).toBe("owner-or-config-changed");
      }
    }

    const SandwApiSchema = Schema.Struct({
      status: Schema.String,
      lastSyncedAt: Schema.String,
      vehicles: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
    });

    const parsedApi = Schema.decodeUnknownSync(Schema.fromJsonString(SandwApiSchema))(
      sandwNative.opening,
    );

    const extraPagination = await Effect.runPromise(
      replayRecordedRun({
        definition: SANDW_SOURCE,
        recording: makeRecording({
          api: JSON.stringify({ ...parsedApi, nextPage: 2 }),
        }),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(extraPagination.finalOutcome)).toBe(true);

    const sample = parsedApi.vehicles[0];

    const conflictingVin = await Effect.runPromise(
      replayRecordedRun({
        definition: SANDW_SOURCE,
        recording: makeRecording({
          api: JSON.stringify({
            ...parsedApi,
            vehicles: sample !== undefined ? [sample, { ...sample, model: "DIFFERENT MODEL" }] : [],
          }),
        }),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(conflictingVin.finalOutcome)).toBe(true);

    // Unknown property injected on an individual vehicle record must fail closed before schema stripping
    const unknownRecordField = await Effect.runPromise(
      replayRecordedRun({
        definition: SANDW_SOURCE,
        recording: makeRecording({
          api: JSON.stringify({
            ...parsedApi,
            vehicles:
              sample !== undefined
                ? [{ ...sample, status: "sold" }, ...parsedApi.vehicles.slice(1)]
                : [],
          }),
        }),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(unknownRecordField.finalOutcome)).toBe(true);
  });

  test("emits legacy stale warning and sends JunkyardIndex/1.0 User-Agent", async () => {
    const SandwApiSchema = Schema.Struct({
      status: Schema.String,
      lastSyncedAt: Schema.String,
      vehicles: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
    });

    const parsedApi = Schema.decodeUnknownSync(Schema.fromJsonString(SandwApiSchema))(
      sandwNative.opening,
    );

    const observedUas: string[] = [];

    const staleRes = await Effect.runPromise(
      replayRecordedRun({
        definition: SANDW_SOURCE,
        recording: makeRecording({
          api: JSON.stringify({ ...parsedApi, status: "stale" }),
        }),
        wrapFetch: (baseFetch) => async (input, init) => {
          const ua = new Headers(init?.headers).get("user-agent");

          if (ua !== null) observedUas.push(ua);

          return baseFetch(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(staleRes.finalOutcome)).toBe(true);
    expect(observedUas).toEqual(["JunkyardIndex/1.0", "JunkyardIndex/1.0", "JunkyardIndex/1.0"]);
    expect(
      staleRes.warnings.some((w) => w.includes("S&W serves cached inventory marked stale")),
    ).toBe(true);
  });
});
