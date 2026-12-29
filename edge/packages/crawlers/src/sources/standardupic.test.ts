import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { STANDARDUPIC_SOURCE } from "./standardupic.ts";

const SHEET_URL =
  "https://docs.google.com/spreadsheets/d/e/2PACX-1vTqoH8E231jiKALG8zOJI3J0u_5R9pRiCV2jTWqtWPjcJaQ_5LhmXrcpAz4b8rd9EWbTTeuTvh8L2ac/pub?gid=0&single=true&output=csv";

const GOOGLE_USER_URL = "https://doc-0s-bg-sheets.googleusercontent.com/pub/test?output=csv";

function makeValidVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const p = "1HGCM826";
  const s = `3A${String(100000 + seq).slice(-6)}`;
  const draft = `${p}0${s}`;
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";
    sum +=
      (/^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)])) * (weights[i] ?? 0);
  }

  const r = sum % 11;

  return `${p}${r === 10 ? "X" : String(r)}${s}`;
}

function makeCsv(count: number): string {
  const lines = [
    "Stock #,Year,Make,Model,Color,Row,Status,Date Created,Last Update,VIN / Part Type",
  ];

  for (let i = 0; i < count; i += 1) {
    lines.push(
      `STK${i},2015,Honda,Civic,Blue,${(i % 20) + 1},Active,12/28/2026,12/28/2026,${makeValidVin(i)}`,
    );
  }

  return `${lines.join("\n")}\n`;
}

describe("standardupic unified-engine source", () => {
  test("falls back to verified published Google Sheets CSV when WP page returns HTTP 403", async () => {
    const recording: RecordedRun = {
      source: "standardupic",
      day: "2026-12-29",
      runId: "test-fallback",
      pages: [
        {
          envelope: {
            version: 1,
            source: "standardupic",
            day: "2026-12-29",
            runId: "test-fallback",
            request: { method: "GET", url: "https://standardautowreckers.com/upic-inventory/" },
            response: {
              status: 403,
              finalUrl: "https://standardautowreckers.com/upic-inventory/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: "<html><body>Forbidden</body></html>",
        },
        {
          envelope: {
            version: 1,
            source: "standardupic",
            day: "2026-12-29",
            runId: "test-fallback",
            request: { method: "GET", url: SHEET_URL },
            response: {
              status: 307,
              finalUrl: SHEET_URL,
              headers: { location: GOOGLE_USER_URL },
            },
          },
          bodyText: "",
        },
        {
          envelope: {
            version: 1,
            source: "standardupic",
            day: "2026-12-29",
            runId: "test-fallback",
            request: { method: "GET", url: GOOGLE_USER_URL },
            response: {
              status: 200,
              finalUrl: GOOGLE_USER_URL,
              headers: { "content-type": "text/csv; charset=utf-8" },
            },
          },
          bodyText: makeCsv(175),
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: STANDARDUPIC_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(175);
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-28");
  });

  test("rejects bad check-digit VINs and conflicting duplicate VIN claims", () => {
    const validVin = makeValidVin(5);
    const badCheck = `${validVin.slice(0, 8)}${validVin[8] === "0" ? "1" : "0"}${validVin.slice(9)}`;

    const csv = [
      "Stock #,Year,Make,Model,Color,Row,Status,Date Created,Last Update,VIN / Part Type",
      `S1,2015,Honda,Civic,Blue,1,Active,12/28/2026,12/28/2026,${validVin}`,
      `S2,2016,Honda,Accord,Red,2,Active,12/28/2026,12/28/2026,${validVin}`,
      `S3,2015,Ford,Focus,Gray,3,Active,12/28/2026,12/28/2026,${badCheck}`,
      "",
    ].join("\n");

    const out = STANDARDUPIC_SOURCE.read(
      {
        key: "standardupic:csv",
        kind: "listing",
        url: SHEET_URL,
        expectedMime: "text/csv",
        yardCode: "toronto",
      },
      {
        finalUrl: GOOGLE_USER_URL,
        status: 200,
        fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/csv",
        bytes: csv.length,
        body: csv,
      },
      { state: undefined },
    );

    if (out instanceof Promise) throw new Error("unexpected async");
    expect(out.cars?.length).toBe(0);
    expect(out.rejected?.length).toBe(3);
  });

  test("fails closed on mid-row CSV cut and falls back on network/timeout errors", () => {
    const validVin = makeValidVin(7);

    // 10-column CSV cut mid-row with no trailing newline fails closed.
    const cutNoNewline = [
      "Stock #,Year,Make,Model,Color,Row,Status,Date Created,Last Update,VIN / Part Type",
      `S1,2015,Honda,Civic,Blue,1,Active,12/28/2026,12/28/2026,${validVin.slice(0, 10)}`,
    ].join("\n");

    expect(() =>
      STANDARDUPIC_SOURCE.read(
        {
          key: "standardupic:csv",
          kind: "listing",
          url: SHEET_URL,
          expectedMime: "text/csv",
          yardCode: "toronto",
        },
        {
          finalUrl: GOOGLE_USER_URL,
          status: 200,
          fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
          cache: { cfCacheStatus: null, ageSeconds: null },
          contentType: "text/csv",
          bytes: cutNoNewline.length,
          body: cutNoNewline,
        },
        { state: undefined },
      ),
    ).toThrow(/terminating newline/iu);

    // 12-column live Google Sheets shape cut before trailing commas also fails closed.
    const cutTwelveCols = [
      "Stock #,Year,Make,Model,Color,Row,Status,Date Created,Last Update,VIN / Part Type,Location,Batch Number",
      `S1,2015,Honda,Civic,Blue,1,Active,12/28/2026,12/28/2026,${validVin}`,
    ].join("\r\n");

    expect(() =>
      STANDARDUPIC_SOURCE.read(
        {
          key: "standardupic:csv",
          kind: "listing",
          url: SHEET_URL,
          expectedMime: "text/csv",
          yardCode: "toronto",
        },
        {
          finalUrl: GOOGLE_USER_URL,
          status: 200,
          fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
          cache: { cfCacheStatus: null, ageSeconds: null },
          contentType: "text/csv",
          bytes: cutTwelveCols.length,
          body: cutTwelveCols,
        },
        { state: undefined },
      ),
    ).toThrow(/columns/iu);

    // Network/timeout failure (status === undefined) triggers verified published CSV fallback.
    const startPage = STANDARDUPIC_SOURCE.start().pages[0];

    if (startPage === undefined) throw new Error("expected start page");

    const fallback = STANDARDUPIC_SOURCE.onPageFailure?.(
      startPage,
      { kind: "transport", detail: "Timed out after 30000 ms." },
      { state: undefined },
    );

    expect(fallback?.next?.[0]?.url).toBe(SHEET_URL);
  });
});
