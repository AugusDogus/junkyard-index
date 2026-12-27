import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { VINPLUS_API, VINPLUS_SEARCH_URL } from "../platforms/vinplus.ts";
import { JOLIET_SOURCE } from "./joliet.ts";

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
      source: "joliet",
      day: DAY,
      runId: "joliet-unit",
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

describe("Joliet source module", () => {
  test("parses single-page native table, enriches from VinPlus API, and strips burnt color", async () => {
    const configJson = JSON.stringify({
      success: true,
      yard_info: { yard_id: "joliet_u_pull_it", status: "active" },
    });

    const html = [
      "<!doctype html><html><body>",
      "<footer>Joliet U-Pull-It 1014 E. Washington Street Joliet, IL 60433 (815) 723-3011</footer>",
      '<table class="table table-parts"><thead><tr>',
      "<th>Year</th><th>Make</th><th>Model</th><th>Stock#</th><th>Vehicle Row</th><th>Date Set in Yard</th>",
      "</tr></thead><tbody>",
      "<tr><td>2014</td><td>FORD</td><td>TAURUS</td><td>STK075102</td><td>99</td><td>08.19.26</td></tr>",
      "<tr><td>2015</td><td>HONDA</td><td>CIVIC</td><td>STK075103</td><td>12</td><td>08.20.26</td></tr>",
      "</tbody></table></body></html>",
    ].join("");

    const searchJson = JSON.stringify({
      success: true,
      match_count: 2,
      matches: [
        {
          stock: "STK075102",
          year: 2014,
          yardLocation: "Joliet U-Pull-It",
          sourceSystem: "crush",
          vin: "1FAHP2J89EG117594",
          make: "FORD",
          model: "TAURUS",
          color: "BURNT",
          vehicleRow: "99",
          dateAdded: "2026-08-19T09:00:18.943",
        },
        {
          stock: "STK075103",
          year: 2015,
          yardLocation: "Joliet U-Pull-It",
          sourceSystem: "crush",
          vin: "19XFB2F59FE000001",
          make: "HONDA",
          model: "CIVIC",
          color: "BLUE",
          vehicleRow: "12",
          dateAdded: "2026-08-20T11:30:00.000",
        },
      ],
      search_criteria: {
        yard_id: "joliet_u_pull_it",
        year_min: 1886,
        year_max: 2100,
        make: null,
        model: null,
      },
    });

    const recording: RecordedRun = {
      source: "joliet",
      day: DAY,
      runId: "joliet-unit",
      pages: [
        page(`${VINPLUS_API}/api/yard-info/joliet`, configJson, {
          contentType: "application/json",
        }),
        page("https://www.jolietupullit.com/inventory", html),
        page(VINPLUS_SEARCH_URL, searchJson, {
          method: "POST",
          contentType: "application/json",
          requestBody: JSON.stringify({
            yard_id: "joliet_u_pull_it",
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
      replayRecordedRun({ definition: JOLIET_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const outcome = result.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    const byVin = new Map(result.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));
    const taurus = byVin.get("1FAHP2J89EG117594");
    const civic = byVin.get("19XFB2F59FE000001");

    expect(taurus?.color).toBeNull();
    expect(taurus?.availableDate).toBe("2026-08-19");
    expect(taurus?.imageUrl).toBeNull();
    expect(taurus?.engine).toBeNull();
    expect(civic?.color).toBe("Blue");
    expect(civic?.availableDate).toBe("2026-08-20");
    expect(civic?.state).toBe("Illinois");
  });
});
