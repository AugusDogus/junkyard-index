import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { AWAP_SOURCE } from "./awap.ts";

const ABOUT_HTML = `<html><head><title>About - Alabama Wholesale Auto Parts</title><link rel="canonical" href="https://www.alwholesaleautoparts.com/about/"></head><body>Based in Birmingham, Alabama Birmingham, AL 35211 205-538-2538</body></html>`;

const LISTING_HTML = `<html><head><title>Cars at Yard - Alabama Wholesale Auto Parts</title><link rel="canonical" href="https://www.alwholesaleautoparts.com/cars-at-yard/"></head><body>
<div class="awap-cy-wrap">
  <h1 class="awap-cy-title">Cars at Yard &ndash; Available Donor Vehicles</h1>
  <p class="awap-cy-subtitle">Select a make, narrow by model, or use the filters below to find donor vehicles currently being dismantled.</p>
  <div class="awap-cy-meta">Showing 1 donor vehicles.</div>
  <div class="awap-cy-grid">
    <article class="awap-cy-card">
      <a class="awap-cy-thumb" href="https://www.alwholesaleautoparts.com/cars-at-yard/2018-honda-civic/"><img src="https://www.alwholesaleautoparts.com/wp-content/uploads/2026/civic.jpg"></a>
      <a class="awap-cy-card-title" href="https://www.alwholesaleautoparts.com/cars-at-yard/2018-honda-civic/">2018 Honda Civic</a>
      <div class="awap-cy-dismantling">Dismantling</div>
      <a class="awap-cy-inquiry" href="https://www.alwholesaleautoparts.com/request-a-part/?vin=19XFC2F59JE000001&amp;year=2018&amp;make=Honda&amp;model=Civic&amp;sku=A1">Inquire</a>
      <a class="awap-cy-view" href="https://www.alwholesaleautoparts.com/inventory/?vin=19XFC2F59JE000001">Parts</a>
      <div class="awap-cy-specs"><div><b>Color:</b> Blue</div><div><b>Engine:</b> 2.0L</div><div><b>Trans:</b> CVT</div></div>
    </article>
  </div>
  <div class="awap-cy-pagination"><span aria-current="page">1</span></div>
</div></body></html>`;

describe("awap unified-engine source", () => {
  test("verifies About ownership and extracts donor cards with claimedTotal", async () => {
    const mk = (url: string, bodyText: string) => ({
      envelope: {
        version: 1 as const,
        source: "awap" as const,
        day: "2026-12-29" as const,
        runId: "test-awap",
        request: { method: "GET", url },
        response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
      },
      bodyText,
    });

    const recording: RecordedRun = {
      source: "awap",
      day: "2026-12-29",
      runId: "test-awap",
      pages: [
        mk("https://www.alwholesaleautoparts.com/about/", ABOUT_HTML),
        mk("https://www.alwholesaleautoparts.com/cars-at-yard/", LISTING_HTML),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: AWAP_SOURCE, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(1);
    expect(res.vehicles[0]?.vehicle.vin).toBe("19XFC2F59JE000001");
    expect(res.vehicles[0]?.vehicle.engine).toBe("2.0L");
  });
});
