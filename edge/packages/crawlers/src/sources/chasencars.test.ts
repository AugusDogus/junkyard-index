import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { STANDARD_VEHICLES_DATATABLE_INIT } from "../platforms/html-table.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { CHASENCARS_SOURCE } from "./chasencars.ts";

const sharedFooter = `<p>Chase N Cars 6471 State Highway 66 Tulsa, OK 74131</p><a href="tel:9185848483">Call</a><a href="https://chasencarsauto.com/inventory/">Inventory</a>`;

const ownerHtml = `<!doctype html><html><head><link rel="canonical" href="https://chasencarsauto.com/"></head><body>
  <p>Simply bring your tools, remove the part yourself. Search our yard inventory online!</p>${sharedFooter}
</body></html>`;

const yardHtml = `<!doctype html><html><head><link rel="canonical" href="https://chasencarsauto.com/visit-our-yard/"></head><body>
  <p>We are a U-pull It Salvage Yard located Tulsa, Oklahoma. Bring your tools, pull the part yourself.</p>${sharedFooter}
</body></html>`;

function makeVin(seq: number): string {
  return `1HGCM82633A${String(100000 + seq).slice(-6)}`;
}

describe("CHASENCARS_SOURCE", () => {
  test("verifies owner, yard, and #vehicles inventory in 3 requests and merges identical-VIN rows", async () => {
    const rows: string[] = [];

    for (let i = 1; i <= 225; i += 1) {
      rows.push(
        `<tr><td data-label="Year">2015</td><td data-label="Make">Toyota</td><td data-label="Model">Camry</td><td data-label="Engine">2.5L</td><td data-label="Color">White</td><td data-label="VIN">${makeVin(i)}</td><td data-label="StockNumber">S${i}</td><td data-label="Row">${i === 1 ? "0" : "12"}</td><td data-label="Arrived">12/20/26</td></tr>`,
      );
    }

    const invHtml = `<!doctype html><html><head><link rel="canonical" href="https://chasencarsauto.com/inventory/"></head><body>
      ${sharedFooter}
      <p>Inventory Updated: 12/28/26</p>
      <script>${STANDARD_VEHICLES_DATATABLE_INIT}</script>
      <table id="vehicles">
        <thead><tr><th>Year</th><th>Make</th><th>Model</th><th>Engine</th><th>Color</th><th>VIN</th><th>Stock#</th><th>Row#</th><th>Arrival Date</th></tr></thead>
        <tbody>${rows.join("")}</tbody>
      </table>
    </body></html>`;

    const recording: RecordedRun = {
      source: "chasencars",
      day: "2026-12-29",
      runId: "chasencars-unit-1",
      pages: [
        {
          envelope: {
            version: 1,
            source: "chasencars",
            day: "2026-12-29",
            runId: "chasencars-unit-1",
            request: { method: "GET", url: "https://chasencarsauto.com/" },
            response: {
              status: 200,
              finalUrl: "https://chasencarsauto.com/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: ownerHtml,
        },
        {
          envelope: {
            version: 1,
            source: "chasencars",
            day: "2026-12-29",
            runId: "chasencars-unit-1",
            request: { method: "GET", url: "https://chasencarsauto.com/visit-our-yard/" },
            response: {
              status: 200,
              finalUrl: "https://chasencarsauto.com/visit-our-yard/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: yardHtml,
        },
        {
          envelope: {
            version: 1,
            source: "chasencars",
            day: "2026-12-29",
            runId: "chasencars-unit-1",
            request: { method: "GET", url: "https://chasencarsauto.com/inventory/" },
            response: {
              status: 200,
              finalUrl: "https://chasencarsauto.com/inventory/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: invHtml,
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: CHASENCARS_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(3);
    expect(res.vehicles).toHaveLength(225);
    expect(res.vehicles[0]?.vehicle.row).toBeNull();
    expect(res.vehicles[1]?.vehicle.row).toBe("12");
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-20");
  });
});
