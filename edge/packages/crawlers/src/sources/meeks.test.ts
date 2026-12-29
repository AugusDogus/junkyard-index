import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { MEEKS_SOURCE } from "./meeks.ts";

const MEEKS_DT =
  '$(document).ready(function(){$("#vehicles").dataTable({"LengthChange":true,"iDisplayLength":10,"Info":true,responsive:true,"AutoWidth":true,"pagingType":"full_numbers","order":[[7,"desc"]]});});';

const ownerHtml = `<!doctype html><html><head><link rel="canonical" href="https://meeksrecycling.com/"></head><body>
  <p>Meeks Pic-N-Pull 1205 Virginia Ave Martinsville, VA (276) 638-0710</p>
  <p>Use your own tools. Independent, Locally-owned, And Operated PIC and PULL Parts yard and SALVAGE YARD. Meeks Recycling and Salvage LLC</p>
  <a href="https://meeksrecycling.com/pic-and-pull/">Full</a>
  <a href="https://meeksrecycling.com/pic-and-pull-inventory/">Yard</a>
</body></html>`;

function makeVin(seq: number): string {
  return `1HGCM82633A${String(100000 + seq).slice(-6)}`;
}

describe("MEEKS_SOURCE", () => {
  test("reconciles full and yard views in 3 requests and nulls differing optional fields across duplicates", async () => {
    const fullRows: string[] = [];
    const yardRows: string[] = [];

    for (let i = 1; i <= 475; i += 1) {
      const vin = makeVin(i);
      const stock = `M${i}`;
      const photo = i === 1 ? '<a href="/vehicle_photos/car_1.jpg">Front</a>' : "";

      fullRows.push(
        `<tr><td>2014</td><td>Honda</td><td>Civic</td><td>${i === 2 ? "Red" : "Blue"}</td><td>${stock}</td><td>${vin}</td><td>Main</td><td>R1</td><td>12/20/26</td><td>${photo}</td><td></td><td></td></tr>`,
      );

      if (i <= 5) {
        yardRows.push(
          `<tr><td>2014</td><td>Honda</td><td>Civic</td><td>${i === 2 ? "Green" : "Blue"}</td><td>${stock}</td><td>${vin}</td><td>R1</td><td>12/20/26</td><td>${photo}</td><td></td><td></td></tr>`,
        );
      }
    }

    const fullHtml = `<!doctype html><html><head><link rel="canonical" href="https://meeksrecycling.com/pic-and-pull/"></head><body>
      <h1>PIC and PULL Full Inventory</h1><p>Meeks Recycling and Salvage LLC Martinsville, VA 276-656-1018</p>
      <script>${MEEKS_DT}</script>
      <table id="vehicles"><thead><tr><th>Year</th><th>Make</th><th>Model</th><th>Color</th><th>Stock #</th><th>VIN #</th><th>Location</th><th>Yard Row</th><th>Arrival Date</th><th>Front</th><th>Rear</th><th>Inside</th></tr></thead><tbody>${fullRows.join("")}</tbody></table>
    </body></html>`;

    const yardHtml = `<!doctype html><html><head><link rel="canonical" href="https://meeksrecycling.com/pic-and-pull-inventory/"></head><body>
      <h1>PIC and PULL Inventory</h1><p>Meeks Recycling and Salvage LLC Martinsville, VA 276-656-1018</p>
      <script>${MEEKS_DT}</script>
      <table id="vehicles"><thead><tr><th>Year</th><th>Make</th><th>Model</th><th>Color</th><th>Stock #</th><th>VIN #</th><th>Vehicle Row</th><th>Arrival Date</th><th>Front</th><th>Rear</th><th>Inside</th></tr></thead><tbody>${yardRows.join("")}</tbody></table>
    </body></html>`;

    const recording: RecordedRun = {
      source: "meeks",
      day: "2026-12-29",
      runId: "meeks-unit-1",
      pages: [
        {
          envelope: {
            version: 1,
            source: "meeks",
            day: "2026-12-29",
            runId: "meeks-unit-1",
            request: { method: "GET", url: "https://meeksrecycling.com/" },
            response: {
              status: 200,
              finalUrl: "https://meeksrecycling.com/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: ownerHtml,
        },
        {
          envelope: {
            version: 1,
            source: "meeks",
            day: "2026-12-29",
            runId: "meeks-unit-1",
            request: { method: "GET", url: "https://meeksrecycling.com/pic-and-pull/" },
            response: {
              status: 200,
              finalUrl: "https://meeksrecycling.com/pic-and-pull/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: fullHtml,
        },
        {
          envelope: {
            version: 1,
            source: "meeks",
            day: "2026-12-29",
            runId: "meeks-unit-1",
            request: { method: "GET", url: "https://meeksrecycling.com/pic-and-pull-inventory/" },
            response: {
              status: 200,
              finalUrl: "https://meeksrecycling.com/pic-and-pull-inventory/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: yardHtml,
        },
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: MEEKS_SOURCE, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(3);
    expect(res.vehicles).toHaveLength(475);
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe(
      "https://meeksrecycling.com/vehicle_photos/car_1.jpg",
    );
    // Row 2 had Red vs Green across views, so color is nulled
    const row2 = res.vehicles.find((v) => v.vehicle.vin === makeVin(2));
    expect(row2?.vehicle.color).toBeNull();
  });
});
