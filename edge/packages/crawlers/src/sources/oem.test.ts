import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { EngineLimits } from "../engine/limits.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { OEM_SOURCE } from "./oem.ts";

const ORIGIN = "https://oemautorecyclers.com";

function oemDoc(body: string, canonical?: string, urgid = "OH40"): string {
  const canonicalTag =
    canonical !== undefined ? `<link rel="canonical" href="${canonical}" />` : "";

  return `<!doctype html><html><head>${canonicalTag}<script>var urgid='${urgid}';</script></head><body><div>OEM Auto Recyclers 481 Township Road 27 Bluffton, OH 45817</div>${body}</body></html>`;
}

describe("oem source", () => {
  test("declares OH40 metadata, http transport, 40s timeout, and 1.6s spacing", async () => {
    expect(OEM_SOURCE.source).toBe("oem");
    expect(OEM_SOURCE.site.transport).toBe("http");

    const limits = await Effect.runPromise(
      EngineLimits.resolve(OEM_SOURCE.site.limits, OEM_SOURCE.site.sharedOriginGroup),
    );

    expect(limits.requestTimeoutMs).toBe(40_000);
    expect(limits.spacingMs).toBe(1_600);
  });

  test("verifies #vehicleCount span, canonical path, alert-warning empty, and extracts Arrive Date, Color, and Row", async () => {
    const vin = "1HGCM82633A004352";

    const pages = {
      [`${ORIGIN}/parts/makes/`]: oemDoc(
        `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/HONDA">HONDA <span class="badge">1</span></a></div>`,
        `${ORIGIN}/parts/makes/`,
      ),
      [`${ORIGIN}/parts/HONDA`]: oemDoc(
        `<div id="menumodellist"><a href="${ORIGIN}/parts/HONDA/ACCORD/">ACCORD <span class="badge">1</span></a><a href="${ORIGIN}/parts/HONDA/CIVIC/">CIVIC <span class="badge">0</span></a></div>`,
      ),
      [`${ORIGIN}/latest-arrivals/`]: oemDoc(
        `<div><span id="vehicleCount">1</div><div id="11500" class="card-price"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/oh40/images/11500/11500_1.jpg" /><div class="car-details"><b>Stock:</b> 11500<b>Year:</b> 2003<b>Make/Model:</b> HONDA ACCORD<b>VIN:</b> ${vin}<b>Arrive Date:</b> 2026-12-27<b>Color:</b> Silver<b>Row:</b> A1</div><a href="${ORIGIN}/parts/HONDA/ACCORD/11500/2003">See Parts</a></div>`,
        `${ORIGIN}/latest-arrivals/`,
      ),
      [`${ORIGIN}/parts/HONDA/ACCORD/`]: oemDoc(
        `<div id="11500" class="card-price"><img src="https://da8h1v3w8q6n5.cloudfront.net/oh40/images/11500/11500_1.jpg" /><div class="car-details"><b>Stock:</b> 11500<b>Year:</b> 2003<b>Make/Model:</b> HONDA ACCORD<b>VIN:</b> ${vin}</div><a href="${ORIGIN}/parts/HONDA/ACCORD/11500/2003">See Parts</a></div>`,
      ),
      [`${ORIGIN}/parts/HONDA/CIVIC/`]: oemDoc(
        `<div class="alert alert-warning" role="alert">No Results Found. Try Browsing Our Parts Or Search Again</div>`,
      ),
    };

    const recording: RecordedRun = {
      source: "oem",
      day: "2026-12-29",
      runId: "oem-test",
      pages: Object.entries(pages).map(([url, bodyText]) => ({
        envelope: {
          version: 1,
          source: "oem",
          day: "2026-12-29",
          runId: "oem-test",
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    };

    const testDef = {
      ...OEM_SOURCE,
      yards:
        OEM_SOURCE.yards.kind === "static"
          ? {
              kind: "static" as const,
              yards: OEM_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
            }
          : OEM_SOURCE.yards,
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: testDef,
        recording,
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(1);
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-27");
    expect(res.vehicles[0]?.vehicle.color).toBe("Silver");
    expect(res.vehicles[0]?.vehicle.row).toBe("A1");
  });
});
