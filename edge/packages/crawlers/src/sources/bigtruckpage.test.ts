import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { BIGTRUCKPAGE_SOURCE } from "./bigtruckpage.ts";

const PROFILE_HTML = `<html><body><main>
<h1>Misiuk Motors LLC</h1>
<p>Strafford, MO</p>
<dl>
  <dt>Phone</dt><dd><a href="tel:+15037805340">(503) 780-5340</a></dd>
  <dt>Address</dt><dd><a aria-label="Open directions to 101 E Monticello ST Strafford MO 65757 in Google Maps" href="https://maps.google.com">101 E Monticello ST Strafford MO 65757</a><span class="text-white">101 E Monticello ST Strafford MO 65757</span></dd>
</dl>
<a href="/sellers/misiuk-motors-llc/dismantling-trucks">Inventory</a>
</main></body></html>`;

const CATALOG_HTML = `<html><body><main>
<h1>Dismantling trucks from <a href="/sellers/misiuk-motors-llc">Misiuk Motors LLC</a></h1>
<p>Select a donor truck by make, model, or VIN. Click a listing to browse parts from that vehicle.</p>
<form method="get"><input name="q" value=""><input name="vin" value=""><input name="make" value="ALL"><input name="model" value="ALL"></form>
<span>1<!-- --> donor trucks</span>
<span>Page <!-- -->1<!-- -->/<!-- -->1</span>
<select aria-label="Items per page"><option value="20" selected="">20<!-- --> / page</option></select>
<div class="if-steel-card">
  <a aria-label="Open donor truck: Western Star 4900" href="/sellers/misiuk-motors-llc/dismantling-trucks/2018-western-star-4900-a1b2c3d4">
    <img src="https://firebasestorage.googleapis.com/v0/b/bigtruckpage.firebasestorage.app/o/trucks%2Fpic.jpg?alt=media&amp;token=abc" alt="2018 Western Star 4900">
    <h3>Western Star<!-- --> <!-- -->4900</h3>
    <span>2018</span>
    <p>VIN <!-- -->5KKHAXDV0JPJZ0001</p>
  </a>
  <a href="/sellers/misiuk-motors-llc">Misiuk Motors LLC</a>
</div>
<a class="if-molten" href="/sellers/misiuk-motors-llc/dismantling-trucks">1</a>
</main></body></html>`;

describe("bigtruckpage unified-engine source", () => {
  test("verifies seller profile, splits multiword make via React comment boundary, and keeps Firebase photo", async () => {
    const mk = (url: string, bodyText: string) => ({
      envelope: {
        version: 1 as const,
        source: "bigtruckpage" as const,
        day: "2026-12-29" as const,
        runId: "test-btp",
        request: { method: "GET", url },
        response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
      },
      bodyText,
    });

    const recording: RecordedRun = {
      source: "bigtruckpage",
      day: "2026-12-29",
      runId: "test-btp",
      pages: [
        mk("https://bigtruckpage.com/sellers/misiuk-motors-llc", PROFILE_HTML),
        mk("https://bigtruckpage.com/sellers/misiuk-motors-llc/dismantling-trucks", CATALOG_HTML),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: BIGTRUCKPAGE_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(1);
    expect(res.vehicles[0]?.vehicle.make).toBe("Western Star");
    expect(res.vehicles[0]?.vehicle.model).toBe("4900");
    expect(res.vehicles[0]?.vehicle.imageUrl).toContain("firebasestorage.googleapis.com");
  });
});
