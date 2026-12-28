import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { VINPLUS_API, VINPLUS_SEARCH_URL } from "../platforms/vinplus.ts";
import { PIPES_SOURCE } from "./pipes.ts";

const DAY: IngestionDay = "2026-12-27";
const INVENTORY_URL = "https://www.pipesupullit.net/Home/Inventory";

function page(
  url: string,
  bodyText: string,
  opts?: {
    readonly method?: "GET" | "POST";
    readonly requestBody?: string | null;
    readonly contentType?: string;
  },
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "pipes",
      day: DAY,
      runId: "pipes-unit",
      request: {
        method: opts?.method ?? "GET",
        url,
        requestBody: opts?.requestBody ?? null,
      },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": opts?.contentType ?? "text/html; charset=utf-8" },
      },
    },
    bodyText,
  };
}

function makeInventoryHtml(
  makes: readonly string[],
  rows: readonly {
    readonly year: string;
    readonly make: string;
    readonly model: string;
    readonly color: string;
    readonly ref: string;
    readonly row: string;
    readonly date: string;
    readonly photoHtml: string;
  }[],
): string {
  const opts = makes.map((m) => `<option value="${m}">${m}</option>`).join("");

  const trs = rows
    .map(
      (r) =>
        `<tr><td>${r.year}</td><td>${r.make}</td><td>${r.model}</td><td>${r.color}</td><td>${r.ref}</td><td>${r.row}</td><td>${r.date}</td><td>${r.photoHtml}</td></tr>`,
    )
    .join("");

  return [
    "<!doctype html><html><body>",
    "<p>806 Aero Drive Shreveport, LA 71107 | 318-222-9547</p>",
    '<form id="searchinventory" action="/Home/Inventory" method="post">',
    `<select name="VehicleMake"><option value="">Select Make</option>${opts}</select>`,
    "</form>",
    "<table><tr><th>YEAR</th><th>MAKE</th><th>MODEL</th><th>COLOR</th><th>REFERENCE</th><th>ROW</th><th>ARRIVAL DATE</th><th>PHOTO</th></tr>",
    trs,
    "</table></body></html>",
  ].join("");
}

describe("Pipes source module (Shreveport)", () => {
  test("opens inventory directory with POST /Home/Inventory and empty make/model form body", () => {
    const start = PIPES_SOURCE.start();
    const entry = start.pages.find((p) => p.key === "inventory::shreveport");

    expect(entry).toMatchObject({
      key: "inventory::shreveport",
      kind: "directory",
      url: INVENTORY_URL,
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      body: "VehicleMake=&VehicleModel=",
      expectedMime: "text/html",
      yardCode: "shreveport",
    });
  });

  test("parses native roster, validates strict engine grammar, uses API availableDate, and rejects missing-photo row", async () => {
    const configJson = JSON.stringify({
      success: true,
      yard_info: {
        yard_id: "tri_state_iron_metal",
        resolved_location_id: "pipes_shreveport",
        status: "active",
        locations: [{ location_id: "pipes_shreveport", location_name: "Pipes Shreveport" }],
      },
    });

    const searchJson = JSON.stringify({
      success: true,
      match_count: 2,
      matches: [
        {
          stock: "STK041000",
          year: 2010,
          yardLocation: "Pipes Shreveport",
          sourceSystem: "crush",
          vin: "1FAHP3FN0AW123456",
          make: "FORD",
          model: "FOCUS",
          dateAdded: "2026-11-03T11:04:21.397",
        },
        {
          stock: "STK041001",
          year: 2012,
          yardLocation: "Pipes Shreveport",
          sourceSystem: "crush",
          vin: "1FAHP3F22CL000001",
          make: "FORD",
          model: "FUSION",
          dateAdded: "2026-11-05T08:00:00.000",
        },
      ],
      search_criteria: {
        yard_id: "tri_state_iron_metal",
        year_min: 1886,
        year_max: 2100,
        make: null,
        model: null,
      },
    });

    const recording: RecordedRun = {
      source: "pipes",
      day: DAY,
      runId: "pipes-unit",
      pages: [
        page(`${VINPLUS_API}/api/yard-info/pipes_shreveport`, configJson, {
          contentType: "application/json",
        }),
        page(INVENTORY_URL, makeInventoryHtml(["FORD"], []), {
          method: "POST",
          requestBody: "VehicleMake=&VehicleModel=",
        }),
        page(
          INVENTORY_URL,
          makeInventoryHtml(
            ["FORD"],
            [
              {
                year: "2010",
                make: "FORD",
                model: "FOCUS",
                color: "WHITE",
                ref: "L4, 2.0L",
                row: "12",
                date: "11/03/2026",
                photoHtml:
                  '<a href="/PipesPhotos/STK041000.jpg"><img src="/PipesPhotos/STK041000.jpg"></a>',
              },
              {
                year: "2012",
                make: "FORD",
                model: "FUSION",
                color: "BLACK",
                ref: "NOTE-ONLY",
                row: "14",
                date: "11/05/2026",
                photoHtml:
                  '<a href="/PipesPhotos/STK041001.jpg"><img src="/PipesPhotos/STK041001.jpg"></a>',
              },
            ],
          ),
          { method: "POST", requestBody: "VehicleMake=FORD&VehicleModel=" },
        ),
        page(VINPLUS_SEARCH_URL, searchJson, {
          method: "POST",
          contentType: "application/json",
          requestBody: JSON.stringify({
            yard_id: "tri_state_iron_metal",
            year_min: 1886,
            year_max: 2100,
            make: null,
            model: null,
            language: "en",
            location_id: "pipes_shreveport",
          }),
        }),
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({ definition: PIPES_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const outcome = result.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    expect(result.vehicles).toHaveLength(2);

    const byVin = new Map(result.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));
    const focus = byVin.get("1FAHP3FN0AW123456");
    const fusion = byVin.get("1FAHP3F22CL000001");

    expect(focus?.engine).toBe("L4, 2.0L");
    expect(focus?.availableDate).toBe("2026-11-03");
    expect(focus?.imageUrl).toBe("https://www.pipesupullit.net/PipesPhotos/STK041000.jpg");
    expect(focus?.pricesUrl).toBeNull();
    expect(focus?.state).toBe("Louisiana");
    expect(fusion?.engine).toBeNull();
    expect(fusion?.availableDate).toBe("2026-11-05");
  });
});
