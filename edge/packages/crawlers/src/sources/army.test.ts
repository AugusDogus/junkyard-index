import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { VehicleResult, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { ARMY_SOURCE } from "./army.ts";

const DAY: IngestionDay = "2026-12-29";
const INVENTORY_URL = "https://armysauto.com/self-service-inventory/";

function makeRow(
  id: number,
  make: string,
  model: string,
  year: string,
  color: string,
  vin: string,
  stock: string,
): string {
  return [
    "<tr>",
    `<td><button class="vehicleModalButton" data-id="${id}" data-bs-target="#vehicleModal${id}">View</button>`,
    `<div id="vehicleModal${id}" class="modal"><div><span>VIN:</span> ${vin}</div><div><span>Stock Number:</span> ${stock}</div></div></td>`,
    `<td>${make}</td><td>${model}</td><td>${year}</td><td>${color}</td>`,
    "</tr>",
  ].join("");
}

const html = [
  `<!doctype html><html><head><link rel="canonical" href="${INVENTORY_URL}" /></head><body>`,
  "<p>Army's is the largest and most up to date self service parts yard in the area. Army's Auto Wrecking 1510 St. John's Rd. Lima, OH 45804 567.371.1244</p>",
  '<form action="">',
  '<select id="vehicle-make" name="vehicle-make"><option selected>Choose...</option><option value="HONDA">HONDA</option></select>',
  '<select id="vehicle-model" name="vehicle-model"><option selected>Choose...</option></select>',
  '<select id="vehicle-start-year" name="vehicle-start-year"><option selected>Choose...</option><option value="1960" selected>1960</option><option value="2026">2026</option></select>',
  '<select id="vehicle-end-year" name="vehicle-end-year"><option selected>Choose...</option><option value="1960">1960</option><option value="2026" selected>2026</option></select>',
  "</form>",
  '<script src="https://armysauto.com/wp-content/plugins/yswp/assets/yswp.js?ver=0.60"></script>',
  '<script src="https://cdn.jsdelivr.net/npm/bootstrap-table@1.24.1/dist/bootstrap-table.min.js"></script>',
  '<table class="bootstrap-tables" data-pagination="false" data-search="true" data-show-toggle="false" data-toolbar=".toolbar" data-use-row-attr-func="true" data-reorderable-rows="false">',
  "<thead><tr><th>Images</th><th>Make</th><th>Model</th><th>Year</th><th>Color</th></tr></thead>",
  "<tbody>",
  makeRow(10, "HONDA", "ACCORD", "2014", "RED", "1HGCM82633A100001", "5512"),
  makeRow(11, "FORD", "N/A", "2017", "BLUE", "1FA6P8CF5H5100003", "5513"),
  "</tbody></table></body></html>",
].join("");

const replay = (bodyText: string) => {
  const recording: RecordedRun = {
    source: "army",
    day: DAY,
    runId: "army-test",
    pages: [
      {
        envelope: {
          version: 1,
          source: "army",
          day: DAY,
          runId: "army-test",
          request: { method: "GET", url: INVENTORY_URL, requestBody: null },
          response: {
            status: 200,
            finalUrl: INVENTORY_URL,
            headers: { "content-type": "text/html; charset=UTF-8" },
          },
        },
        bodyText,
      },
    ],
  };

  return Effect.runPromise(replayRecordedRun({ definition: ARMY_SOURCE, recording }));
};

describe("army unified-engine source", () => {
  test("verifies YardSmart yswp page scope, parses modal VIN/stock, and accepts valid cars", async () => {
    const res = await replay(html);

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(1);
    expect(res.rejectedDetails.length).toBe(1);

    // 1 valid + 1 rejected (50% > 30% cap, and < 77 minimum floor) -> held cleanly.
    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const held = res.finalOutcome.outcomes.find(VerifiedYardOutcomes.$is("KeptYard"));

      expect(held).toBeDefined();
    }

    if (ARMY_SOURCE.yards.kind === "static" && ARMY_SOURCE.yards.yards[0] !== undefined) {
      const mapped = ARMY_SOURCE.toVehicle(
        {
          id: "10",
          make: "HONDA",
          model: "ACCORD",
          year: "2014",
          color: "RED",
          stock: "5512",
          vin: "1HGCM82633A004352",
        },
        ARMY_SOURCE.yards.yards[0],
      );

      expect(VehicleResult.$is("Accepted")(mapped)).toBe(true);

      if (VehicleResult.$is("Accepted")(mapped)) {
        expect(mapped.vehicle.stockNumber).toBe("5512");
        expect(mapped.vehicle.color).toBe("Red");
      }
    }
  });

  test("accepts bumped plugin and CDN script releases", async () => {
    const res = await replay(
      html
        .replace("yswp.js?ver=0.60", "yswp.js?ver=0.61")
        .replace("bootstrap-table@1.24.1", "bootstrap-table@1.25.0"),
    );

    expect(res.rejectedDetails.length).toBe(1);
  });

  test.each([
    ["yswp/assets/yswp.js", "yswp/assets/other.js"],
    ["bootstrap-table.min.js", "other.min.js"],
  ])("fails when %s is gone", async (published, replaced) => {
    const res = await replay(html.replace(published, replaced));

    expect(res.rejectedDetails).toEqual([]);
    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
  });
});
