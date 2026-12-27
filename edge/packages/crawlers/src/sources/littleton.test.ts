import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { VINPLUS_API, VINPLUS_APP_ORIGIN, VINPLUS_SEARCH_URL } from "../platforms/vinplus.ts";
import { LITTLETON_SOURCE } from "./littleton.ts";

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
      source: "littleton",
      day: DAY,
      runId: "littleton-unit",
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

describe("Littleton source module", () => {
  test("parses single-page table with VinPlus embed and enriches API color and availableDate", async () => {
    const configJson = JSON.stringify({
      success: true,
      yard_info: { yard_id: "littleton_u_pull_it", status: "active" },
    });

    const html = [
      "<!doctype html><html><body>",
      `<script>iframe.src = "${VINPLUS_APP_ORIGIN}/parts/littleton";</script>`,
      '<table class="table table-parts"><thead><tr>',
      "<th>Year</th><th>Make</th><th>Model</th><th>Stock#</th><th>Vehicle Row</th><th>Date Set in Yard</th>",
      "</tr></thead><tbody>",
      "<tr><td>2005</td><td>ACURA</td><td>MDX</td><td>STK056374</td><td>35</td><td>11.04.26</td></tr>",
      "</tbody></table></body></html>",
    ].join("");

    const searchJson = JSON.stringify({
      success: true,
      match_count: 1,
      matches: [
        {
          stock: "STK056374",
          year: 2005,
          yardLocation: "Littleton U-Pull-It",
          sourceSystem: "crush",
          vin: "2HNYD18845H540309",
          make: "ACURA",
          model: "MDX",
          color: "BLACK",
          vehicleRow: "35",
          dateAdded: "2026-11-04T11:45:31.863",
        },
      ],
      search_criteria: {
        yard_id: "littleton_u_pull_it",
        year_min: 1886,
        year_max: 2100,
        make: null,
        model: null,
      },
    });

    const recording: RecordedRun = {
      source: "littleton",
      day: DAY,
      runId: "littleton-unit",
      pages: [
        page(`${VINPLUS_API}/api/yard-info/littleton`, configJson, {
          contentType: "application/json",
        }),
        page("https://littletonupullit.com/vehicle-inventory", html),
        page(VINPLUS_SEARCH_URL, searchJson, {
          method: "POST",
          contentType: "application/json",
          requestBody: JSON.stringify({
            yard_id: "littleton_u_pull_it",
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
      replayRecordedRun({ definition: LITTLETON_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const outcome = result.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    expect(result.vehicles).toHaveLength(1);

    const mdx = result.vehicles[0]?.vehicle;
    expect(mdx?.vin).toBe("2HNYD18845H540309");
    expect(mdx?.color).toBe("Black");
    expect(mdx?.availableDate).toBe("2026-11-04");
    expect(mdx?.state).toBe("Colorado");
    expect(mdx?.detailsUrl).toBe("https://littletonupullit.com/vehicle-inventory");
  });

  test("holds yard when VinPlus embed URL is missing from native page", async () => {
    const recording: RecordedRun = {
      source: "littleton",
      day: DAY,
      runId: "littleton-missing-embed",
      pages: [
        page(
          `${VINPLUS_API}/api/yard-info/littleton`,
          JSON.stringify({
            success: true,
            yard_info: { yard_id: "littleton_u_pull_it", status: "active" },
          }),
          { contentType: "application/json" },
        ),
        page(
          "https://littletonupullit.com/vehicle-inventory",
          "<html><body><table><tr><th>Year</th><th>Make</th><th>Model</th><th>Stock#</th><th>Vehicle Row</th><th>Date Set in Yard</th></tr></table></body></html>",
        ),
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({ definition: LITTLETON_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(result.finalOutcome)).toBe(true);
  });
});
