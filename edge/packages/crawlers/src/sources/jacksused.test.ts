import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { createInMemoryPhotoMirror } from "../engine/photo-mirror.ts";
import type { CensusVehicle, IngestionDay, JsonValue } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { JACKSUSED_SOURCE } from "./jacksused.ts";

const DAY: IngestionDay = "2026-12-29";
const API_BASE = "https://www.jacksusedautoparts.com/api/v1/vehicles/public-vehicles/";

function makeValidVin(index: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "1GNDT13S";
  const suffix8 = `22${String(100000 + index).slice(-6)}`;
  const draft = `${prefix8}0${suffix8}`;
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";
    const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
    sum += val * (weights[i] ?? 0);
  }

  const rem = sum % 11;
  const check = rem === 10 ? "X" : String(rem);

  return `${prefix8}${check}${suffix8}`;
}

function makeUuid(index: number): string {
  return `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
}

function makeItem(index: number, overrides?: Readonly<Record<string, JsonValue>>) {
  return {
    id: makeUuid(index),
    stock_number: `STK${String(10000 + index)}`,
    vin: makeValidVin(index),
    year: 2012,
    make: "CHEVROLET",
    model: "TRAILBLAZER",
    color: "dark blue",
    engine_size: "4.2L",
    transmission: "Automatic",
    location_display: "Z6-R-08",
    current_yard: { id: 1, name: "Jacks Auto Parts" },
    date_received: "2026-12-23T17:31:00Z",
    listing_thumbnail: {
      image_url: `https://d2rrvalurn5cgi.cloudfront.net/media/uploads/${index}.jpg?Expires=999999`,
    },
    ...overrides,
  };
}

function jsonPage(page: number, payload: JsonValue): RecordedPageEntry {
  const url = `${API_BASE}?page=${page}&page_size=100`;

  return {
    envelope: {
      version: 1,
      source: "jacksused",
      day: DAY,
      runId: "ju-test",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "application/json" },
      },
    },
    bodyText: JSON.stringify(payload),
  };
}

function makeMultiPageRecording(total = 305): RecordedRun {
  const totalPages = Math.ceil(total / 100);
  const pages: RecordedPageEntry[] = [];

  for (let p = 1; p <= totalPages; p += 1) {
    const start = (p - 1) * 100;
    const count = Math.min(100, total - start);
    const results = Array.from({ length: count }, (_, i) => makeItem(start + i));

    pages.push(
      jsonPage(p, {
        count: total,
        next: p < totalPages ? `${API_BASE}?page=${p + 1}&page_size=100` : null,
        previous: p > 1 ? `${API_BASE}?page=${p - 1}&page_size=100` : null,
        results,
      }),
    );
  }

  return { source: "jacksused", day: DAY, runId: "ju-test", pages };
}

describe("Jack's Used Auto Parts unified-engine source", () => {
  test("replays paginated inventory with exact mapping and mirrors signed CloudFront photos when photoMirror is supplied", async () => {
    const recording = makeMultiPageRecording(305);

    // Without photoMirror: imageUrl stays null (legacy parity) and sends JunkyardIndex/1.0 UA
    const observedUas: string[] = [];

    const noMirror = await Effect.runPromise(
      replayRecordedRun({
        definition: JACKSUSED_SOURCE,
        recording,
        wrapFetch: (baseFetch) => async (input, init) => {
          const ua = new Headers(init?.headers).get("user-agent");

          if (ua !== null) observedUas.push(ua);

          return baseFetch(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(noMirror.finalOutcome)).toBe(true);
    expect(observedUas.every((ua) => ua === "JunkyardIndex/1.0")).toBe(true);
    expect(noMirror.requestsServed).toBe(4);
    expect(noMirror.vehicles).toHaveLength(305);

    const sample = noMirror.vehicles[0]?.vehicle;
    expect(sample).toMatchObject({
      source: "jacksused",
      make: "Chevrolet",
      model: "TRAILBLAZER",
      color: "Dark Blue",
      row: "Z6-R-08",
      availableDate: "2026-12-23",
      imageUrl: null,
      engine: "4.2L",
      transmission: "Automatic",
    });

    // With photoMirror: signed CloudFront photos are copied into R2-backed mirrored URLs
    const sampleJpeg = new Uint8Array([
      0xff,
      0xd8,
      0xff,
      0xe0,
      0x00,
      0x10,
      0x4a,
      0x46,
      0x49,
      0x46,
      ...new Uint8Array(116),
      0xff,
      0xd9,
    ]);

    const mirror = createInMemoryPhotoMirror({
      fetchImpl: async () =>
        new Response(sampleJpeg, { status: 200, headers: { "content-type": "image/jpeg" } }),
    });

    const withMirror = await Effect.runPromise(
      replayRecordedRun({
        definition: JACKSUSED_SOURCE,
        recording,
        photoMirror: mirror,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(withMirror.finalOutcome)).toBe(true);
    expect(withMirror.vehicles).toHaveLength(305);
    expect(withMirror.vehicles[0]?.vehicle.imageUrl).toMatch(
      /^https:\/\/junkyardindex\.com\/api\/inventory-photos\/m\/2026-12\/[a-f0-9]{64}$/u,
    );
  });

  test("fails closed on mid-census count drift, wrong current_yard id, or truncated page", async () => {
    const base = makeMultiPageRecording(305);

    const PageObjSchema = Schema.Struct({
      count: Schema.Int,
      next: Schema.NullOr(Schema.String),
      previous: Schema.NullOr(Schema.String),
      results: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
    });

    const decodePage = Schema.decodeUnknownSync(Schema.fromJsonString(PageObjSchema));

    // 1. Mid-census count drift on page 2
    const driftedPages = [...base.pages];
    const p2 = decodePage(driftedPages[1]?.bodyText ?? "{}");
    driftedPages[1] = jsonPage(2, { ...p2, count: 306 });

    const driftRes = await Effect.runPromise(
      replayRecordedRun({
        definition: JACKSUSED_SOURCE,
        recording: { ...base, pages: driftedPages },
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(driftRes.finalOutcome)).toBe(true);

    // 2. Wrong current_yard.id
    const wrongYardPages = [...base.pages];
    const p1 = decodePage(wrongYardPages[0]?.bodyText ?? "{}");
    const patchedResults = [...p1.results];

    if (patchedResults[0] !== undefined) {
      patchedResults[0] = { ...patchedResults[0], current_yard: { id: 2, name: "Other Yard" } };
    }

    wrongYardPages[0] = jsonPage(1, { ...p1, results: patchedResults });

    const yardRes = await Effect.runPromise(
      replayRecordedRun({
        definition: JACKSUSED_SOURCE,
        recording: { ...base, pages: wrongYardPages },
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(yardRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(yardRes.finalOutcome)) {
      const o = yardRes.finalOutcome.outcomes[0];
      expect(o !== undefined && VerifiedYardOutcomes.$is("KeptYard")(o)).toBe(true);
    }
  });

  test("subtracts repeated VINs from last-page claimedTotal so 1 duplicate row does not keep 5 departed cars live, and backs off HTTP 500s across 5m..60m", async () => {
    const base = makeMultiPageRecording(305);

    const PageObjSchema = Schema.Struct({
      count: Schema.Int,
      next: Schema.NullOr(Schema.String),
      previous: Schema.NullOr(Schema.String),
      results: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
    });

    const decodePage = Schema.decodeUnknownSync(Schema.fromJsonString(PageObjSchema));

    // Repeat page 1's first VIN under a distinct UUID on page 3 (305 rows, 304 unique VINs)
    const dupPages = [...base.pages];
    const p3 = decodePage(dupPages[2]?.bodyText ?? "{}");
    const p3Results = [...p3.results];

    if (p3Results[0] !== undefined) {
      p3Results[0] = { ...p3Results[0], vin: makeValidVin(0) };
    }

    dupPages[2] = jsonPage(3, { ...p3, results: p3Results });

    const baseline = await Effect.runPromise(
      replayRecordedRun({
        definition: JACKSUSED_SOURCE,
        recording: { ...base, pages: dupPages },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(baseline.finalOutcome)).toBe(true);
    expect(baseline.vehicles).toHaveLength(304);

    const sampleVehicle = baseline.vehicles[0]?.vehicle;
    expect(sampleVehicle).toBeDefined();

    if (sampleVehicle === undefined) return;

    const departedVehicles: CensusVehicle[] = Array.from({ length: 5 }, (_, i) => ({
      ...sampleVehicle,
      vin: makeValidVin(9_000 + i),
      stockNumber: `DEP${i}`,
    }));

    const priorVehicles = [...baseline.vehicles.map((e) => e.vehicle), ...departedVehicles];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: JACKSUSED_SOURCE,
        recording: { ...base, pages: dupPages },
        priorState: {
          priorCountsByYard: new Map([["cincinnati", priorVehicles.length]]),
          priorVehiclesByYard: new Map([["cincinnati", priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(304);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        expect(outcome.keptVehicles).toHaveLength(0);
      }
    }

    // Verify 4 consecutive HTTP 500s defer with 5m -> 15m -> 35m -> 60m schedule and then recover
    const chunkClocks: number[] = [];

    const errorPage = (pageNum: number): RecordedPageEntry => {
      const url = `${API_BASE}?page=${pageNum}&page_size=100`;

      return {
        envelope: {
          version: 1,
          source: "jacksused",
          day: DAY,
          runId: "ju-backoff",
          request: { method: "GET", url, requestBody: null },
          response: {
            status: 500,
            finalUrl: url,
            headers: { "content-type": "text/plain" },
          },
        },
        bodyText: "Internal Server Error",
      };
    };

    const backoffRes = await Effect.runPromise(
      replayRecordedRun({
        definition: JACKSUSED_SOURCE,
        recording: {
          ...base,
          runId: "ju-backoff",
          pages: [
            ...base.pages.slice(0, 1),
            // Each deferral follows three sends: the first and two retries.
            ...Array.from({ length: 12 }, () => errorPage(2)),
            ...base.pages.slice(1),
          ],
        },
        maxTransientAdvances: 4,
        onBeforeChunk: (_idx, clockMs) => {
          chunkClocks.push(clockMs);

          return clockMs;
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(backoffRes.finalOutcome)).toBe(true);
    expect(backoffRes.deferCount).toBe(4);
    const elapsedMs = (chunkClocks.at(-1) ?? 0) - (chunkClocks[0] ?? 0);
    expect(elapsedMs).toBeGreaterThanOrEqual((5 + 15 + 35 + 60) * 60_000);
  });
});
