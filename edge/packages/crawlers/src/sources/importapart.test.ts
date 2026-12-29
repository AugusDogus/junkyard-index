import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { IMPORTAPART_SOURCE } from "./importapart.ts";

const JSON_LD = `<script type="application/ld+json">${JSON.stringify({
  "@type": "AutoPartsStore",
  name: "Importapart",
  telephone: "+1-314-502-3104",
  address: {
    streetAddress: "7373 Hazelwood Ave",
    addressLocality: "Hazelwood",
    addressRegion: "MO",
    postalCode: "63042",
  },
})}</script>`;

const LIST_HTML = `<html><head>${JSON_LD}</head><body>
<h1>CURRENT INVENTORY</h1><p>Browse the vehicles we're currently parting out.</p>
<a class="partouts__card" href="/blogs/part-outs/2006-bmw-330i-e90-part-out"><h2 class="partouts__card-title">2006 BMW 330i E90 Part Out</h2></a>
<div class="partouts__pagination"><span class="partouts-pagination-current">1</span></div>
</body></html>`;

const DETAIL_HTML = `<html><head>${JSON_LD}</head><body>
<h1>2006 BMW 330i E90 Part Out</h1>
<div class="blog-post-content"><rte-formatter>
<p>06-11 BMW 330i<br>VIN: WBAVB33576KS00001<br>Stock # IA-2601</p>
<p>Located at 7373 Hazelwood Ave, Hazelwood, MO 63042</p>
</rte-formatter></div>
</body></html>`;

describe("importapart unified-engine source", () => {
  test("verifies JSON-LD identity, traverses Shopify blog catalog and detail, and matches BMW chassis family", async () => {
    const mk = (url: string, bodyText: string) => ({
      envelope: {
        version: 1 as const,
        source: "importapart" as const,
        day: "2026-12-29" as const,
        runId: "test-ia",
        request: { method: "GET", url },
        response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
      },
      bodyText,
    });

    const recording: RecordedRun = {
      source: "importapart",
      day: "2026-12-29",
      runId: "test-ia",
      pages: [
        mk("https://importapart.com/blogs/part-outs", LIST_HTML),
        mk("https://importapart.com/blogs/part-outs/2006-bmw-330i-e90-part-out", DETAIL_HTML),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: IMPORTAPART_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(1);
    expect(res.vehicles[0]?.vehicle.vin).toBe("WBAVB33576KS00001");
    expect(res.vehicles[0]?.vehicle.make).toBe("BMW");
    expect(res.vehicles[0]?.vehicle.model).toBe("330i");
    expect(res.vehicles[0]?.vehicle.stockNumber).toBe("IA-2601");
  });
});
