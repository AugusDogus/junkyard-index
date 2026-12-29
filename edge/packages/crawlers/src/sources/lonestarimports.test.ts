import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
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
      pages.push(makePage(url, "Internal Server Error", "text/plain", 500));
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
});
