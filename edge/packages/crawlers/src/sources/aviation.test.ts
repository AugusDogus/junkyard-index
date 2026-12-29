import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { EngineLimits } from "../engine/limits.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { AVIATION_SOURCE } from "./aviation.ts";

const ORIGIN = "https://aviationauto.com";
const MAKES_URL = `${ORIGIN}/used-parts/makes/`;

function aviationDoc(body: string, urgid = "AZ30"): string {
  return `<!doctype html><html><head><script>var urgid="${urgid}";var apsFrontend={"makesBrowseUrl":"${MAKES_URL}#aps-search-by-makes"};</script></head><body><a href="tel:520-574-1700">520-574-1700</a><div>Aviation Auto Salvage</div>${body}</body></html>`;
}

describe("aviation source", () => {
  test("declares AZ30 metadata, urg:aws shared origin, proxy transport, and 3.5s spacing", async () => {
    expect(AVIATION_SOURCE.source).toBe("aviation");
    expect(AVIATION_SOURCE.site.sharedOriginGroup).toBe("urg:aws");
    expect(AVIATION_SOURCE.site.transport).toBe("proxy");

    const limits = await Effect.runPromise(
      EngineLimits.resolve(AVIATION_SOURCE.site.limits, AVIATION_SOURCE.site.sharedOriginGroup),
    );

    expect(limits.spacingMs).toBe(3_500);
  });

  test("handles empty homepage arrivals widget with gallery carousel buttons and extracts arrive date", async () => {
    const vin = "1HGCM82633A004352";

    const pages = {
      [`${ORIGIN}/contact/`]: aviationDoc(
        `<div>5231 East Drexel Tucson, AZ 85706</div><iframe src="https://maps.google.com/?q=Aviation%20Auto%20Salvage%20Recycle%205231%20E%20Drexel%20Rd%2C%20Tucson%2C%20AZ%2085706"></iframe>`,
      ),
      [`${ORIGIN}/used-parts/makes/`]: aviationDoc(
        `<div class="aps-parts-main" data-type="makes"><button class="carousel-control-prev aps-gallery-carousel-control" data-bs-target="#apsPartsGalleryCarousel">Previous</button><a class="aps-make-link" href="${ORIGIN}/used-parts/HONDA"><span class="aps-make-link__label">HONDA</span><span class="aps-make-link__count">1</span></a></div>`,
      ),
      [`${ORIGIN}/used-parts/HONDA`]: aviationDoc(
        `<div class="aps-parts-main" data-type="models"><a class="aps-model-link" href="${ORIGIN}/used-parts/HONDA/ACCORD"><span class="aps-make-link__label">ACCORD</span><span class="aps-make-link__count">1</span></a></div>`,
      ),
      [`${ORIGIN}/`]: aviationDoc(
        `<h2>Latest Arrivals</h2><div class="aps-latest-arrivals"><button class="carousel-control-prev aps-gallery-carousel-control" data-bs-target="#apsLaGalleryCarousel">Previous</button><p class="aps-la-no-results">No vehicles found.</p></div>`,
      ),
      [`${ORIGIN}/used-parts/HONDA/ACCORD`]: aviationDoc(
        `<a href="${ORIGIN}/used-parts/HONDA/ACCORD/">ACCORD</a><div class="aps-parts-main" data-type="vehicles"><p>Some vehicles may not show parts available if we haven't parted them out yet.</p><div class="aps-la-card-premium"><img class="aps-la-img-premium" src="https://da8h1v3w8q6n5.cloudfront.net/az30/images/RR100/RR100_1.jpg" /><a class="aps-la-card-link-premium" href="${ORIGIN}/used-parts/HONDA/ACCORD/RR100/2003"><h3 class="aps-la-title-premium">HONDA ACCORD</h3><p class="aps-la-subtitle-premium--vin">VIN: ${vin}</p><div class="aps-la-right-val-premium">Year 2003</div><div class="aps-la-stat--stock"><div class="aps-la-stat-value">RR100</div></div><div class="aps-la-stat--arrive"><div class="aps-la-stat-value">2026-12-20</div></div></a></div></div>`,
      ),
    };

    const recording: RecordedRun = {
      source: "aviation",
      day: "2026-12-29",
      runId: "aviation-test",
      pages: Object.entries(pages).map(([url, bodyText]) => ({
        envelope: {
          version: 1,
          source: "aviation",
          day: "2026-12-29",
          runId: "aviation-test",
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    };

    const testDef = {
      ...AVIATION_SOURCE,
      yards:
        AVIATION_SOURCE.yards.kind === "static"
          ? {
              kind: "static" as const,
              yards: AVIATION_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
            }
          : AVIATION_SOURCE.yards,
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
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-20");
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe(
      "https://da8h1v3w8q6n5.cloudfront.net/az30/images/RR100/RR100_1.jpg",
    );
  });
});
