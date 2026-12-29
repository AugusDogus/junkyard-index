import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { PARTSGALORE_SOURCE } from "./partsgalore.ts";

function makeVin(seq: number): string {
  return `1HGCM82633A${String(100000 + seq).slice(-6)}`;
}

describe("PARTSGALORE_SOURCE", () => {
  test("parses #alldata table including pre-1981 serials and preserves ISO midnight yard dates", async () => {
    const rows: string[] = [
      "<tr><td>1973</td><td>Ford</td><td>LTD</td><td>3W62H144845</td><td>BROWN</td><td>2026-09-24</td><td>100</td></tr>",
    ];

    for (let i = 1; i <= 505; i += 1) {
      rows.push(
        `<tr><td>2015</td><td>Chevrolet</td><td>Cruze</td><td>${makeVin(i)}</td><td>SILVER</td><td>2026-12-18</td><td>42</td></tr>`,
      );
    }

    const html = `<!doctype html><html><body>
      <table id="alldata" style="display: none">
        <thead><tr><td>Year</td><td>Make</td><td>Model</td><td>VIN</td><td>Color</td><td>Yard Date</td><td>Row</td></tr></thead>
        <tbody>${rows.join("")}</tbody>
      </table>
    </body></html>`;

    const recording: RecordedRun = {
      source: "partsgalore",
      day: "2026-12-29",
      runId: "pg-unit-1",
      pages: [
        {
          envelope: {
            version: 1,
            source: "partsgalore",
            day: "2026-12-29",
            runId: "pg-unit-1",
            request: { method: "GET", url: "https://parts-galore.com/inventory/" },
            response: {
              status: 200,
              finalUrl: "https://parts-galore.com/inventory/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: html,
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: PARTSGALORE_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(1);
    expect(res.vehicles).toHaveLength(506);
    expect(res.vehicles[0]?.vehicle.vin).toBe("3W62H144845");
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-09-24T00:00:00.000Z");
    expect(res.vehicles[0]?.vehicle.pricesUrl).toBe("https://parts-galore.com/parts-price-list/");
  });
});
