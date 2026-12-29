import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { IPULLUPULL_SOURCE } from "./ipullupull.ts";

const DIR_HTML = `<html><body><div class="section breakout bg_black"><figure class="wp-block-image"><a href="https://ipullupull.com/locations/sacramento-ca/">Sac</a></figure></div></body></html>`;

const YARD_HTML = `<html><body><script type="application/ld+json">${JSON.stringify({
  "@type": "AutoDealer",
  address: {
    streetAddress: "123 Yard Rd",
    addressLocality: "Sacramento, CA",
    postalCode: "95828",
    addressCountry: "USA",
  },
  telephone: "916-555-0100",
  geo: { latitude: 38.51, longitude: -121.41 },
})}</script></body></html>`;

const MEDIA_HTML = `<html><body><section data-slug="inventory-pricing" data-page="1" data-per-page="96" data-total="4">
<article data-stock="1001" data-gallery='[{"url":"https://ipullupull.com/wp-content/uploads/ipullupull-optimized/ab/1234-large.webp"}]'><dl><dt>Stock #</dt><dd>1001</dd><dt>VIN</dt><dd>1HGCM82633A004352</dd><dt>Yard City</dt><dd>Sacramento</dd></dl></article>
<article data-stock="1002" data-gallery='[]'><dl><dt>Stock #</dt><dd>1002</dd><dt>VIN</dt><dd>2HGFA16588H300001</dd><dt>Yard City</dt><dd>Sacramento</dd></dl></article>
<article data-stock="1003" data-gallery='[]'><dl><dt>Stock #</dt><dd>1003</dd><dt>VIN</dt><dd>1FAHP3FN0AW123456</dd><dt>Yard City</dt><dd>Sacramento</dd></dl></article>
<article data-stock="1004" data-gallery='[]'><dl><dt>Stock #</dt><dd>1004</dd><dt>VIN</dt><dd>1FMCU0D71BKA12345</dd><dt>Yard City</dt><dd>Sacramento</dd></dl></article>
</section></body></html>`;

const CSV_TEXT = [
  "Stock Number,Status,Yard Date,Yard City,Year,Make,Model,Vehicle Row,Color,Vin,Transmission,Engine",
  "1001,Available,2026-12-28T08:00:00,Sacramento,2003,Honda,Accord,12,Blue,1HGCM82633A004352,Auto,2.4L",
  "1002,Available,2026-12-27T08:00:00,Sacramento,2008,Honda,Civic,14,Red,2HGFA16588H300001,Manual,1.8L",
  "1003,Sold (2 unsold parts),2026-12-27T08:00:00,Sacramento,2010,Ford,Focus,15,White,1FAHP3FN0AW123456,Auto,2.0L",
  "1004,Available,2026-12-27T08:00:00,Sacramento,2011,Ford,Escape,300,Black,1FMCU0D71BKA12345,Auto,2.5L",
  "",
].join("\n");

function makeRecording(csv: string): RecordedRun {
  const mk = (url: string, bodyText: string, ct = "text/html; charset=UTF-8") => ({
    envelope: {
      version: 1 as const,
      source: "ipullupull" as const,
      day: "2026-12-29" as const,
      runId: "test-run",
      request: { method: "GET", url },
      response: { status: 200, finalUrl: url, headers: { "content-type": ct } },
    },
    bodyText,
  });

  return {
    source: "ipullupull",
    day: "2026-12-29",
    runId: "test-run",
    pages: [
      mk("https://ipullupull.com/locations/", DIR_HTML),
      mk("https://ipullupull.com/locations/sacramento-ca/", YARD_HTML),
      mk(
        "https://ipullupull.com/inventory-pricing/?ipull_inventory_pricing_perpage=96&ipull_inventory_pricing_sort=stock_number&ipull_inventory_pricing_order=asc&ipull_inventory_pricing_page=1",
        MEDIA_HTML,
      ),
      mk(
        "https://ipullupull.com/inventory-pricing/?ipull_export=1&slug=inventory-pricing&type=inventory&format=csv",
        csv,
        "text/csv; charset=UTF-8",
      ),
    ],
  };
}

describe("ipullupull unified-engine source", () => {
  test("discovers yards, joins media photos, and filters sold/row-300 rows", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({ definition: IPULLUPULL_SOURCE, recording: makeRecording(CSV_TEXT) }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(2);

    const byVin = new Map(res.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));
    expect(byVin.get("1HGCM82633A004352")?.imageUrl).toBe(
      "https://ipullupull.com/wp-content/uploads/ipullupull-optimized/ab/1234-large.webp",
    );
    expect(byVin.get("2HGFA16588H300001")?.imageUrl).toBeNull();
    expect(byVin.get("1HGCM82633A004352")?.availableDate).toBe("2026-12-28T00:00:00.000Z");
  });

  test("fails closed when a CSV vehicle is absent from the media catalog or CSV row count disagrees with media total", async () => {
    const extraCsv =
      CSV_TEXT +
      "1999,Available,2026-12-28T08:00:00,Sacramento,2012,Toyota,Camry,9,Gray,4T1BF1FK9CU123456,Auto,2.5L\n";

    const resExtra = await Effect.runPromise(
      replayRecordedRun({ definition: IPULLUPULL_SOURCE, recording: makeRecording(extraCsv) }),
    );

    expect(ChunkRunOutcome.$is("Failed")(resExtra.finalOutcome)).toBe(true);
    expect(resExtra.vehicles.length).toBe(0);

    // Truncated CSV (only 2 rows when media catalog total is 4) also fails closed.
    const truncatedCsv = [
      "Stock Number,Status,Yard Date,Yard City,Year,Make,Model,Vehicle Row,Color,Vin,Transmission,Engine",
      "1001,Available,2026-12-28T08:00:00,Sacramento,2003,Honda,Accord,12,Blue,1HGCM82633A004352,Auto,2.4L",
      "1002,Available,2026-12-27T08:00:00,Sacramento,2008,Honda,Civic,14,Red,2HGFA16588H300001,Manual,1.8L",
      "",
    ].join("\n");

    const resTrunc = await Effect.runPromise(
      replayRecordedRun({ definition: IPULLUPULL_SOURCE, recording: makeRecording(truncatedCsv) }),
    );

    expect(ChunkRunOutcome.$is("Failed")(resTrunc.finalOutcome)).toBe(true);
    expect(resTrunc.vehicles.length).toBe(0);
  });
});
