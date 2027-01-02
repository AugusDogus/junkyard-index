import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { LONESTARIMPORTS_SOURCE } from "./lonestarimports.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://www.lonestarimport.com";
const DOC_PATHS = ["/", "/about", "/contact", "/new-arrivals"] as const;

const LonestarNativeFixtureSchema = Schema.Struct({
  openingDocuments: Schema.Array(Schema.String),
  openingPages: Schema.Array(Schema.String),
});

const decodeFixture = Schema.decodeUnknownSync(Schema.fromJsonString(LonestarNativeFixtureSchema));

const nativeFixture = decodeFixture(
  gunzipSync(
    readFileSync(
      resolve(
        import.meta.dir,
        "../../../../../src/server/ingestion/lonestarimports-test-fixtures/native.json.gz",
      ),
    ),
  ).toString("utf8"),
);

function makePage(
  url: string,
  bodyText: string,
  contentType: string,
  status = 200,
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "lonestarimports",
      day: DAY,
      runId: "ls-fixture",
      request: { method: "GET", url, requestBody: null },
      response: {
        status,
        finalUrl: url,
        headers: { "content-type": contentType },
      },
    },
    bodyText,
  };
}

function makeRecording(opts?: {
  readonly doc0Override?: string;
  readonly inject500OnPage2?: boolean;
}): RecordedRun {
  const pages: RecordedPageEntry[] = [];

  for (let i = 0; i < DOC_PATHS.length; i += 1) {
    const path = DOC_PATHS[i] ?? "/";

    const html =
      i === 0 && opts?.doc0Override !== undefined
        ? opts.doc0Override
        : (nativeFixture.openingDocuments[i] ?? "");

    pages.push(makePage(`${ORIGIN}${path}`, html, "text/html; charset=utf-8"));
  }

  for (let i = 0; i < nativeFixture.openingPages.length; i += 1) {
    const url = `${ORIGIN}/api/new-arrivals?page=${i + 1}`;
    const body = nativeFixture.openingPages[i] ?? "";

    if (i === 1 && opts?.inject500OnPage2 === true) {
      // One more than the in-place retries, so the page defers.
      for (let n = 0; n < 3; n += 1) {
        pages.push(makePage(url, "Internal Server Error", "text/plain", 500));
      }
    }

    pages.push(makePage(url, body, "application/json; charset=utf-8"));
  }

  return { source: "lonestarimports", day: DAY, runId: "ls-fixture", pages };
}

describe("Lonestar Imports unified-engine source", () => {
  test("replays legacy fixture in single-read mode and defers cleanly on transient HTTP 500", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: LONESTARIMPORTS_SOURCE,
        recording: makeRecording({ inject500OnPage2: true }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.deferCount).toBe(1);
    expect(res.cursorExceededSoftLimit).toBe(false);
    expect(res.vehicles.length).toBeGreaterThanOrEqual(843);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }

    const sample = res.vehicles[0]?.vehicle;
    expect(sample?.source).toBe("lonestarimports");
    expect(sample?.locationCode).toBe("houston");
    expect(sample?.detailsUrl).toMatch(
      /^https:\/\/www\.lonestarimport\.com\/new-arrivals\?stock=LS/u,
    );
    expect(sample?.partsUrl).toMatch(/^https:\/\/www\.lonestarimport\.com\/parts\?/u);
  });

  test("holds yard when owner document assertions change", async () => {
    const badDoc = (nativeFixture.openingDocuments[0] ?? "").replaceAll("22 acres", "changed site");

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: LONESTARIMPORTS_SOURCE,
        recording: makeRecording({ doc0Override: badDoc }),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("owner-or-config-changed");
      }
    }
  });

  test("rejects unknown record properties before schema stripping, backs off HTTP 500s across 5m..60m, and sends JunkyardIndex/1.0 UA", async () => {
    const LsPageObjSchema = Schema.Struct({
      data: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
      pagination: Schema.Record(Schema.String, Schema.Json),
    });

    const page1 = Schema.decodeUnknownSync(Schema.fromJsonString(LsPageObjSchema))(
      nativeFixture.openingPages[0] ?? "{}",
    );

    const firstRow = page1.data[0];

    const unknownFieldPages = makeRecording().pages.map((p, idx) =>
      idx === DOC_PATHS.length && firstRow !== undefined
        ? makePage(
            p.envelope.request.url,
            JSON.stringify({
              ...page1,
              data: [{ ...firstRow, status: "sold" }, ...page1.data.slice(1)],
            }),
            "application/json; charset=utf-8",
          )
        : p,
    );

    const unknownFieldRes = await Effect.runPromise(
      replayRecordedRun({
        definition: LONESTARIMPORTS_SOURCE,
        recording: {
          source: "lonestarimports",
          day: DAY,
          runId: "ls-unknown-key",
          pages: unknownFieldPages,
        },
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(unknownFieldRes.finalOutcome)).toBe(true);

    // Verify 4 consecutive HTTP 500s defer with 5m -> 15m -> 35m -> 60m schedule and then recover
    const basePages = makeRecording().pages;
    const p2 = basePages[DOC_PATHS.length + 1];
    const observedUas: string[] = [];
    const chunkClocks: number[] = [];

    const multi500Pages =
      p2 !== undefined
        ? [
            ...basePages.slice(0, DOC_PATHS.length + 1),
            // Each deferral follows three sends: the first and two retries.
            ...Array.from({ length: 12 }, () =>
              makePage(p2.envelope.request.url, "err", "text/plain", 500),
            ),
            ...basePages.slice(DOC_PATHS.length + 1),
          ]
        : basePages;

    const multi500Res = await Effect.runPromise(
      replayRecordedRun({
        definition: LONESTARIMPORTS_SOURCE,
        recording: {
          source: "lonestarimports",
          day: DAY,
          runId: "ls-multi-500",
          pages: multi500Pages,
        },
        maxTransientAdvances: 4,
        onBeforeChunk: (_idx, clockMs) => {
          chunkClocks.push(clockMs);

          return clockMs;
        },
        wrapFetch: (baseFetch) => async (input, init) => {
          const ua = new Headers(init?.headers).get("user-agent");

          if (ua !== null) observedUas.push(ua);

          return baseFetch(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(multi500Res.finalOutcome)).toBe(true);
    expect(multi500Res.deferCount).toBe(4);
    expect(observedUas.every((ua) => ua === "JunkyardIndex/1.0")).toBe(true);
    // Total clock advance across 4 deferrals covers 5m + 15m + 35m + 60m = 115m
    const elapsedMs = (chunkClocks.at(-1) ?? 0) - (chunkClocks[0] ?? 0);
    expect(elapsedMs).toBeGreaterThanOrEqual((5 + 15 + 35 + 60) * 60_000);
  });

  test("subtracts repeated VINs from claimedTotal without keeping 5 departed cars live and quarantines conflicting real VINs", async () => {
    const LsPageObjSchema = Schema.Struct({
      data: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
      pagination: Schema.Record(Schema.String, Schema.Json),
    });

    const decodeLsPage = Schema.decodeUnknownSync(Schema.fromJsonString(LsPageObjSchema));
    const baseRec = makeRecording();
    const firstApiIdx = DOC_PATHS.length;
    const p1 = decodeLsPage(baseRec.pages[firstApiIdx]?.bodyText ?? "{}");

    const isStr = Schema.is(Schema.String);

    // Pick two active rows on page 1 so we can inject (a) an identical repeat and (b) a conflicting identity
    const activeRows = p1.data.filter(
      (r) =>
        isStr(r.VIN) &&
        r.VIN.length === 17 &&
        isStr(r.Stock) &&
        isStr(r.Description) &&
        !/\b(?:CRUSH|SOLD)\b/iu.test(r.Description),
    );

    const rowA = activeRows[0];
    const rowB = activeRows[1];
    expect(rowA).toBeDefined();
    expect(rowB).toBeDefined();

    if (rowA === undefined || rowB === undefined) return;

    const p1WithDup = p1.data.map((r) => (r === rowB ? { ...rowA } : r));

    const dupPages = baseRec.pages.map((p, idx) =>
      idx === firstApiIdx
        ? makePage(
            p.envelope.request.url,
            JSON.stringify({ ...p1, data: p1WithDup }),
            "application/json; charset=utf-8",
          )
        : p,
    );

    const dupBaseline = await Effect.runPromise(
      replayRecordedRun({
        definition: LONESTARIMPORTS_SOURCE,
        recording: { ...baseRec, runId: "ls-dup-base", pages: dupPages },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(dupBaseline.finalOutcome)).toBe(true);
    expect(dupBaseline.cursorExceededSoftLimit).toBe(false);

    const sampleVehicle = dupBaseline.vehicles[0]?.vehicle;
    expect(sampleVehicle).toBeDefined();

    if (sampleVehicle === undefined) return;

    const departedVins = [
      "1HGCM82633A004352",
      "1FAFP404X1F192837",
      "1G1ZT51806F100001",
      "2T1BR32E54C200002",
      "3N1AB61E98L300003",
    ];

    const departedVehicles: CensusVehicle[] = departedVins.map((vin, i) => ({
      ...sampleVehicle,
      vin,
      stockNumber: `LS9990${i}`,
      detailsUrl: `${ORIGIN}/new-arrivals?stock=LS9990${i}`,
    }));

    const priorVehicles = [...dupBaseline.vehicles.map((e) => e.vehicle), ...departedVehicles];

    const dupWithPrior = await Effect.runPromise(
      replayRecordedRun({
        definition: LONESTARIMPORTS_SOURCE,
        recording: { ...baseRec, runId: "ls-dup-prior", pages: dupPages },
        priorState: {
          priorCountsByYard: new Map([["houston", priorVehicles.length]]),
          priorVehiclesByYard: new Map([["houston", priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(dupWithPrior.finalOutcome)).toBe(true);
    expect(dupWithPrior.vehicles).toHaveLength(dupBaseline.vehicles.length);

    if (ChunkRunOutcome.$is("Complete")(dupWithPrior.finalOutcome)) {
      const outcome = dupWithPrior.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        expect(outcome.keptVehicles).toHaveLength(0);
      }
    }

    // Conflicting real VIN (same VIN as rowA, distinct Stock/detailsUrl from rowB) must be quarantined
    const p1WithConflict = p1.data.map((r) => (r === rowB ? { ...rowB, VIN: rowA.VIN } : r));

    const conflictPages = baseRec.pages.map((p, idx) =>
      idx === firstApiIdx
        ? makePage(
            p.envelope.request.url,
            JSON.stringify({ ...p1, data: p1WithConflict }),
            "application/json; charset=utf-8",
          )
        : p,
    );

    const conflictRes = await Effect.runPromise(
      replayRecordedRun({
        definition: LONESTARIMPORTS_SOURCE,
        recording: { ...baseRec, runId: "ls-conflict", pages: conflictPages },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(conflictRes.finalOutcome)).toBe(true);
    expect(conflictRes.vehicles.some((v) => v.vehicle.vin === rowA.VIN)).toBe(false);
  });
});
