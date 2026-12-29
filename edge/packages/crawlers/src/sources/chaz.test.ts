import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { CHAZ_SOURCE } from "./chaz.ts";

const ORIGIN = "https://www.chazsauto.com";

function chazDoc(body: string, title = "Chaz", urgid = "MD08"): string {
  return `<!doctype html><html><head><title>${title}</title><script>var urgid='${urgid}';</script></head><body><a href="tel:410-876-7815">410-876-7815</a><div>Chaz's Used Auto Parts 6035 Taneytown Pike</div>${body}</body></html>`;
}

describe("chaz source", () => {
  test("declares MD08 metadata, solo origin, and proxy transport", () => {
    expect(CHAZ_SOURCE.source).toBe("chaz");
    expect(CHAZ_SOURCE.site.sharedOriginGroup).toBeUndefined();
    expect(CHAZ_SOURCE.site.transport).toBe("proxy");
  });

  test("unions recent-arrivals with Enter Date, verifies data-vehicle inquiry, and handles &-to--and empty heading", async () => {
    const vin = "1HGCM82633A004352";

    const pages = {
      [`${ORIGIN}/contact/`]: chazDoc(
        `<div>Taneytown, MD 21787</div><iframe src="https://www.google.com/maps/embed?pb=Chaz%27s%20Used%20Auto%20Parts%20%26%20Towing%20Inc"></iframe>`,
      ),
      [`${ORIGIN}/parts/makes/`]: chazDoc(
        `<div id="iiscont"><div class="iisMakesMenu"><a class="iis-center-block" href="/parts/CHRYSLER">CHRYSLER <span class="badge">1</span></a></div></div>`,
      ),
      [`${ORIGIN}/parts/CHRYSLER`]: chazDoc(
        `<div id="iiscont"><a class="iis-center-block" href="/parts/CHRYSLER/TOWN_-and_COUNTRY/">TOWN &amp; COUNTRY <span class="badge">1</span></a></div>`,
      ),
      [`${ORIGIN}/recent-arrivals/`]: chazDoc(
        `<div class="card-deck"><div class="card-price"><div class="card-img"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/md08/images/C10/C10_1.jpg" /></div><div class="car-details"><b>Stock:</b> C10<br/><b>Year:</b> 2015<br/><b>Make/Model:</b> CHRYSLER TOWN &amp; COUNTRY<br/><b>VIN:</b> ${vin}<br/><b>Enter Date:</b> 2026-12-27<br/></div><a href="/parts/CHRYSLER/TOWN_and__COUNTRY/C10/2015">See Parts</a><button data-vehicle="2015 CHRYSLER TOWN &amp; COUNTRY - VIN ${vin}">Inquire</button></div></div>`,
        "Recent Arrivals - Chaz's Used Auto Parts & Towing",
      ),
      [`${ORIGIN}/parts/CHRYSLER/TOWN_-and_COUNTRY/`]: chazDoc(
        `<h2>Used CHRYSLER TOWN -and COUNTRY</h2><div id="iiscont"><h3>No Results Found. Try Browsing Our Parts Or Search Again</h3></div>`,
      ),
    };

    const recording: RecordedRun = {
      source: "chaz",
      day: "2026-12-28",
      runId: "chaz-test",
      pages: Object.entries(pages).map(([url, bodyText]) => ({
        envelope: {
          version: 1,
          source: "chaz",
          day: "2026-12-28",
          runId: "chaz-test",
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    };

    const testDef = {
      ...CHAZ_SOURCE,
      yards:
        CHAZ_SOURCE.yards.kind === "static"
          ? {
              kind: "static" as const,
              yards: CHAZ_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
            }
          : CHAZ_SOURCE.yards,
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
    expect(res.vehicles[0]?.vehicle.model).toBe("TOWN & COUNTRY");
  });
});
