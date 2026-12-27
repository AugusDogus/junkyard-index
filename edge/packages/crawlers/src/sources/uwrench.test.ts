import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { VINPLUS_API, VINPLUS_SEARCH_URL } from "../platforms/vinplus.ts";
import { UWRENCH_SOURCE } from "./uwrench.ts";

const DAY: IngestionDay = "2026-12-27";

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
      source: "uwrench",
      day: DAY,
      runId: "uwrench-unit",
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

describe("Tri-State U-Wrench source module", () => {
  test("parses 8-column native table, preserves native engine/color, strips burned color, and uses API availableDate", async () => {
    const configJson = JSON.stringify({
      success: true,
      yard_info: { yard_id: "tri_state_u_wrench_and_save", status: "active" },
    });

    const html = [
      "<!doctype html><html><body>",
      "<footer>3310 Old Cape Rd, Jackson Missouri 573-987-3322</footer>",
      '<table id="vehicles"><thead><tr>',
      "<th>Year</th><th>Make</th><th>Model</th><th>Color</th><th>Engine</th><th>Stock#</th><th>Vehicle Row</th><th>Date Set in Yard</th>",
      "</tr></thead><tbody>",
      "<tr><td>2004</td><td>JEEP</td><td>WRANGLER</td><td>RED</td><td>4.0</td><td>STK000802</td><td>1</td><td>06/26/18</td></tr>",
      "<tr><td>2011</td><td>KIA</td><td>OPTIMA</td><td>BURNED</td><td>2.4</td><td>STK000803</td><td>4</td><td>12/20/26</td></tr>",
      "</tbody></table></body></html>",
    ].join("");

    const searchJson = JSON.stringify({
      success: true,
      match_count: 2,
      matches: [
        {
          stock: "STK000802",
          year: 2004,
          yardLocation: "Tri-State U-Wrench and Save",
          sourceSystem: "crush",
          vin: "1J4FA49S94P785631",
          make: "JEEP",
          model: "WRANGLER TJ",
          color: "RED",
          vehicleRow: "1",
          dateAdded: "2018-06-26T14:59:35.830",
        },
        {
          stock: "STK000803",
          year: 2011,
          yardLocation: "Tri-State U-Wrench and Save",
          sourceSystem: "crush",
          vin: "KNAGM4A71B5123456",
          make: "KIA",
          model: "OPTIMA",
          color: "BURNED",
          vehicleRow: "4",
          dateAdded: "2026-12-20T10:15:00.000",
        },
      ],
      search_criteria: {
        yard_id: "tri_state_u_wrench_and_save",
        year_min: 1886,
        year_max: 2100,
        make: null,
        model: null,
      },
    });

    const recording: RecordedRun = {
      source: "uwrench",
      day: DAY,
      runId: "uwrench-unit",
      pages: [
        page(`${VINPLUS_API}/api/yard-info/uwrench`, configJson, {
          contentType: "application/json",
        }),
        page("https://uwrenchandsave.com/inventory/", html),
        page(VINPLUS_SEARCH_URL, searchJson, {
          method: "POST",
          contentType: "application/json",
          requestBody: JSON.stringify({
            yard_id: "tri_state_u_wrench_and_save",
            year_min: 1886,
            year_max: 2100,
            make: null,
            model: null,
            language: "en",
            location_id: null,
          }),
        }),
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({ definition: UWRENCH_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const outcome = result.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    const byVin = new Map(result.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));
    const wrangler = byVin.get("1J4FA49S94P785631");
    const optima = byVin.get("KNAGM4A71B5123456");

    expect(wrangler?.model).toBe("WRANGLER");
    expect(wrangler?.engine).toBe("4.0");
    expect(wrangler?.color).toBe("Red");
    expect(wrangler?.availableDate).toBe("2018-06-26");
    expect(wrangler?.state).toBe("Missouri");
    expect(optima?.color).toBeNull();
    expect(optima?.availableDate).toBe("2026-12-20");
  });
});
