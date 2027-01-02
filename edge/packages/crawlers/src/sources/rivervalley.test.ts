import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { VehicleResult, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry } from "../testing/replay.ts";
import { RIVERVALLEY_SOURCE } from "./rivervalley.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://rivervalleytruckparts.com";

const FOOTER =
  '<p>River Valley Truck Parts</p><p>288 W South Tec Drive, Kankakee, IL 60901</p><a href="tel:815-936-0406">815-936-0406</a>';

function rec(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "rivervalley",
      day: DAY,
      runId: "rv-source-test",
      request: { method: "GET", url },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText,
  };
}

describe("River Valley source module", () => {
  test("verifies Kankakee ownership, desc-title detail control, and strips placeholder stock/engine values", async () => {
    expect(RIVERVALLEY_SOURCE.site.pacing).toBeUndefined();
    expect(RIVERVALLEY_SOURCE.yards.kind).toBe("static");

    if (RIVERVALLEY_SOURCE.yards.kind !== "static") return;

    const yard = RIVERVALLEY_SOURCE.yards.yards[0];
    expect(yard?.code).toBe("kankakee");
    expect(yard?.initialMinimumCount).toBe(517);

    if (yard === undefined) return;

    const mapped = RIVERVALLEY_SOURCE.toVehicle(
      {
        id: "197454",
        title: "2015 International ProStar",
        year: "2015",
        make: "International",
        model: "ProStar",
        vin: "3HSDJAPR2FN123456",
        stockNumber: "N/A",
        imageUrl: "https://images.truckpartsinventory.com/trucks/24174/197454.jpg",
        detailsUrl: `${ORIGIN}/truck-description/?truck=197454`,
        condition: "Salvage",
        engine: "Unknown",
      },
      yard,
    );

    expect(VehicleResult.$is("Accepted")(mapped)).toBe(true);

    if (VehicleResult.$is("Accepted")(mapped)) {
      expect(mapped.vehicle.stockNumber).toBeNull();
      expect(mapped.vehicle.engine).toBeNull();
    }

    // Verify full replay passes detail control and holds only on minimum floor when < 517 cards
    const card = [
      '<div class="list-item">',
      '<a href="/truck-description/?truck=197454"><img data-src="https://images.truckpartsinventory.com/trucks/24174/197454.jpg" /></a>',
      '<h2><a href="/truck-description/?truck=197454">2015 International ProStar</a></h2>',
      "<div><h6>Truck Make:</h6></div><div><p>International</p></div>",
      "<div><h6>Truck Model:</h6></div><div><p>ProStar</p></div>",
      "<div><h6>Vin Number:</h6></div><div><p>3HSDJAPR2FN123456</p></div>",
      "<div><h6>Lot Number:</h6></div><div><p>N/A</p></div>",
      "<div><h6>Condition:</h6></div><div><p>Salvage</p></div>",
      "<div><h6>Engine Model:</h6></div><div><p>Unknown</p></div>",
      '<a href="/truck-description/?truck=197454">Details</a>',
      "</div>",
    ].join("");

    const pager =
      '<ul class="pagination"><span class="pagination-info">1-1 of 1</span><li class="active">1</li></ul>';

    const listHtml = `<!doctype html><html><body>${FOOTER}<div class="filter-title">Current Filters</div><div class="filter-list">Condition: Salvage</div><div class="well"></div>${pager}${card}${pager}</body></html>`;

    const detailHtml = [
      `<!doctype html><html><body>${FOOTER}`,
      '<div class="desc-title"><h1>Lot #197454 - Now Wrecking</h1></div>',
      '<div class="detail-title">VIN</div><div class="detail-description">3HSDJAPR2FN123456</div>',
      '<div class="detail-title">Year</div><div class="detail-description">2015</div>',
      '<div class="detail-title">Make</div><div class="detail-description">International</div>',
      '<div class="detail-title">Model</div><div class="detail-description">ProStar</div>',
      "</body></html>",
    ].join("");

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: RIVERVALLEY_SOURCE,
        recording: {
          source: "rivervalley",
          day: DAY,
          runId: "rv-test",
          pages: [
            rec(`${ORIGIN}/new-arrivals/?f-condition=nw`, listHtml),
            rec(`${ORIGIN}/truck-description/?truck=197454`, detailHtml),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(res.finalOutcome)) return;

    const out = res.finalOutcome.outcomes?.[0];
    expect(out !== undefined && VerifiedYardOutcomes.$is("KeptYard")(out)).toBe(true);

    if (out !== undefined && VerifiedYardOutcomes.$is("KeptYard")(out)) {
      expect(out.reason).toBe("below-minimum-floor");
    }
  });

  test("holds yard when desc-title heading container is missing on detail control", async () => {
    const card = [
      '<div class="list-item">',
      '<a href="/truck-description/?truck=197454"></a>',
      '<h2><a href="/truck-description/?truck=197454">2015 International ProStar</a></h2>',
      "<div><h6>Truck Make:</h6></div><div><p>International</p></div>",
      "<div><h6>Truck Model:</h6></div><div><p>ProStar</p></div>",
      "<div><h6>Vin Number:</h6></div><div><p>3HSDJAPR2FN123456</p></div>",
      "<div><h6>Condition:</h6></div><div><p>Salvage</p></div>",
      '<a href="/truck-description/?truck=197454">Details</a>',
      "</div>",
    ].join("");

    const pager =
      '<ul class="pagination"><span class="pagination-info">1-1 of 1</span><li class="active">1</li></ul>';

    const listHtml = `<!doctype html><html><body>${FOOTER}<div class="filter-title">Current Filters</div><div class="filter-list">Condition: Salvage</div><div class="well"></div>${pager}${card}${pager}</body></html>`;
    const badDetail = `<!doctype html><html><body>${FOOTER}<h1>Lot #197454 - Now Wrecking</h1></body></html>`;

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: RIVERVALLEY_SOURCE,
        recording: {
          source: "rivervalley",
          day: DAY,
          runId: "rv-bad-detail",
          pages: [
            rec(`${ORIGIN}/new-arrivals/?f-condition=nw`, listHtml),
            rec(`${ORIGIN}/truck-description/?truck=197454`, badDetail),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(res.finalOutcome)) return;

    const out = res.finalOutcome.outcomes?.[0];
    expect(out !== undefined && VerifiedYardOutcomes.$is("KeptYard")(out)).toBe(true);

    if (out !== undefined && VerifiedYardOutcomes.$is("KeptYard")(out)) {
      expect(out.reason).toBe("owner-or-config-changed");
    }
  });
});
