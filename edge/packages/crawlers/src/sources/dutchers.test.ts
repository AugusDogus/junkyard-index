import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { VehicleResult, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { htpListingUrl, htpSliceUrl, htpStoreUrl } from "../platforms/heavytruckparts.ts";
import { replayRecordedRun, type RecordedPageEntry } from "../testing/replay.ts";
import { DUTCHERS_SOURCE } from "./dutchers.ts";

const DAY: IngestionDay = "2026-12-29";
const REF = { supplier: "3987345", store: "1" } as const;
const SCOPE_URL = "https://dutchersinc.com/fresh-heavy-duty-parts-vehicles/";

const VALID_SCOPE_HTML = [
  "<!doctype html><html><body>",
  "<h1>Fresh Heavy Duty vehicles purchased for Parts. Contact us with your needs or wants</h1>",
  `<a href="${htpStoreUrl(REF)}">Search for Heavy Truck Parts</a>`,
  "<p>Dutcher's Inc. Automotive &amp; Heavy Truck Parts - 4495 Cramer Road, Morrisville, NY 13408</p>",
  '<h2 data-title="FOR SALE. $95,000 2020 Freightliner M2 106 4X4, clean">Unit 1</h2>',
  '<h2 data-title="2024 Cat 306 with only 165 hours time for a rebuild runs and drives">Unit 2</h2>',
  "</body></html>",
].join("");

function rec(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "dutchers",
      day: DAY,
      runId: "dutchers-source-test",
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

describe("Dutcher's source module", () => {
  test("verifies dutchersinc.com scope page and holds yard if retail/rebuild scope changes", async () => {
    expect(DUTCHERS_SOURCE.site.sharedOriginGroup).toBe("heavytruckparts");
    expect(DUTCHERS_SOURCE.site.limits?.spacingMs?.value).toBe(1_500);

    const changedScope = VALID_SCOPE_HTML.replace("FOR SALE. $95,000", "SOLD OUT");

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: DUTCHERS_SOURCE,
        recording: {
          source: "dutchers",
          day: DAY,
          runId: "dutchers-scope-drift",
          pages: [rec(SCOPE_URL, changedScope)],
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

  test("quarantines 2020 Freightliner M2 106 and 2024 Cat 306 scope overlaps while accepting valid vin-only records", async () => {
    const storeHtml = [
      "<!doctype html><html><body>",
      "Dutchers Inc Heavy Truck Div NY | 4495 Cramer rd | MORRISVILLE, NY 13408 | 315-684-9212 | dedicated to our heavy truck parts division",
      `<a href="${htpListingUrl(REF, 1)}">Complete Vehicle - 2</a>`,
      "</body></html>",
    ].join("");

    const makeCard = (id: string, year: string, make: string, model: string, vin: string) =>
      [
        '<div class="product">',
        `<a href="/item/${make}/${model.replace(/\s+/gu, "-")}/Complete-Vehicle/3987345/1/${id}"></a>`,
        `<h3><a href="/item/${make}/${model.replace(/\s+/gu, "-")}/Complete-Vehicle/3987345/1/${id}">${year} ${make} ${model} Complete Vehicle</a></h3>`,
        `<button onclick="create_estimate(3987345, ${id}, 1, 9000, '${make}', '${model}', 'empty')">E</button>`,
        `<span class="prod-attrib">VIN #: ${vin}</span>`,
        '<p class="location">Sold by: Dutchers Inc Heavy Truck Div NY Location: MORRISVILLE NY</p>',
        "</div>",
      ].join("");

    const listingHtml = `<!doctype html><html><body><div class="search_result_div">${[
      makeCard("101", "2020", "Freightliner", "M2 106", "3ALACXD22LDLY9806"),
      makeCard("102", "2018", "Mack", "GU713", "1M2AX07C0JM012345"),
    ].join("")}</div></body></html>`;

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: DUTCHERS_SOURCE,
        recording: {
          source: "dutchers",
          day: DAY,
          runId: "dutchers-quarantine",
          pages: [
            rec(SCOPE_URL, VALID_SCOPE_HTML),
            rec(htpStoreUrl(REF), storeHtml),
            rec(htpListingUrl(REF, 1), listingHtml),
            rec(htpSliceUrl(REF, { start: 1000, end: 9999, make: null }, 1), listingHtml),
          ],
        },
      }),
    );

    // 1 accepted vehicle is below initialMinimumCount (193), so yard holds on floor;
    // verify the quarantine rejection and direct toVehicle acceptance on non-overlap rows.
    expect(res.rejectedDetails).toHaveLength(1);
    expect(res.rejectedDetails[0]?.vin).toBe("3ALACXD22LDLY9806");
    expect(res.rejectedDetails[0]?.reason).toBe("unresolved-native-scope");

    expect(DUTCHERS_SOURCE.yards.kind).toBe("static");

    if (DUTCHERS_SOURCE.yards.kind !== "static") return;

    const yard = DUTCHERS_SOURCE.yards.yards[0];
    expect(yard).toBeDefined();

    if (yard === undefined) return;

    const accepted = DUTCHERS_SOURCE.toVehicle(
      {
        record: {
          id: "102",
          url: "https://www.heavytruckparts.net/item/Mack/GU713/Complete-Vehicle/3987345/1/102",
          year: "2018",
          make: "Mack",
          model: "GU713",
          vin: "1M2AX07C0JM012345",
          description: "",
          imageUrl: null,
          engine: null,
          transmission: null,
        },
        maxYear: 2100,
      },
      yard,
    );

    expect(VehicleResult.$is("Accepted")(accepted)).toBe(true);
  });
});
