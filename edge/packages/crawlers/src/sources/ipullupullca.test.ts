import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { IPULLUPULLCA_SOURCE } from "./ipullupullca.ts";

function makeCsv(rows: readonly string[]): string {
  return ["Date Added,Year,Make,Model,VIN,Stock#,Yard,Row,Fresh Set", ...rows, ""].join("\n");
}

function makeRecording(csv: string): RecordedRun {
  return {
    source: "ipullupullca",
    day: "2026-12-29",
    runId: "test-run",
    pages: [
      {
        envelope: {
          version: 1,
          source: "ipullupullca",
          day: "2026-12-29",
          runId: "test-run",
          request: { method: "GET", url: "https://ipullupullcanada.ca/edmonton.csv" },
          response: {
            status: 200,
            finalUrl: "https://ipullupullcanada.ca/edmonton.csv",
            headers: { "content-type": "text/csv;charset=UTF-8" },
          },
        },
        bodyText: csv,
      },
    ],
  };
}

describe("ipullupullca unified-engine source", () => {
  test("parses Edmonton rows, ignores other yards, and prefers newest date on duplicate VIN", () => {
    const csv = makeCsv([
      "2026-12-20,2012,Honda,Civic,2HGFA16588H300001,STK-OLD,Edmonton,10,No",
      "2026-12-28,2012,Honda,Civic,2HGFA16588H300001,STK-NEW,Edmonton,12,Yes",
      "2026-12-28,2015,Ford,Focus,1FADP3F20FL100001,STK-CAL,Calgary,5,No",
      "2026-12-28,2015,Ford,Focus,BAD,STK-BAD,Edmonton,6,No",
    ]);

    const startPage = IPULLUPULLCA_SOURCE.start().pages[0];

    if (startPage === undefined) throw new Error("expected start page");

    const outcome = IPULLUPULLCA_SOURCE.read(
      startPage,
      {
        finalUrl: "https://ipullupullcanada.ca/edmonton.csv",
        status: 200,
        fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/csv",
        bytes: csv.length,
        body: csv,
      },
      { state: undefined },
    );

    if (outcome instanceof Promise) throw new Error("unexpected async");
    expect(outcome.cars?.length).toBe(2);
    expect(outcome.cars?.[0]?.row.stock).toBe("STK-NEW");
    expect(outcome.rejected?.length).toBe(1);
  });

  test("fails closed on unterminated CSV", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: IPULLUPULLCA_SOURCE,
        recording: makeRecording(
          "Date Added,Year,Make,Model,VIN,Stock#,Yard,Row,Fresh Set\n2026-12-28,2012,Honda,Civic,2HGFA16588H300001,STK1,Edmonton,1,No",
        ),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(0);
  });
});
