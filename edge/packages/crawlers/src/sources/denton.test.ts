import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { EngineLimits } from "../engine/limits.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { DENTON_SOURCE } from "./denton.ts";

const ORIGIN = "https://dentonauto.com";

function dentonDoc(body: string, urgid = "KS12"): string {
  return `<!doctype html><html><head><script>var urgid='${urgid}';</script></head><body>${body}</body></html>`;
}

describe("denton source", () => {
  test("declares KS12 metadata, http transport, bot UA profile, and 3.5s spacing", async () => {
    expect(DENTON_SOURCE.source).toBe("denton");
    expect(DENTON_SOURCE.site.transport).toBe("http");
    expect(DENTON_SOURCE.site.userAgentProfile).toBe("bot");

    const limits = await Effect.runPromise(
      EngineLimits.resolve(DENTON_SOURCE.site.limits, DENTON_SOURCE.site.sharedOriginGroup),
    );

    expect(limits.spacingMs).toBe(3_500);
  });

  test("quarantines AD80068, normalizes trailing-slash make URLs, and maps NISSAN/DATSUN arrivals", async () => {
    const arrivalVin = "1N4AL3AP0FC481440";

    const altimaVins = [
      ["1N4AL3AP2FC481441", "AD9002"],
      ["1N4AL3AP4FC481442", "AD9003"],
      ["1N4AL3AP6FC481443", "AD9004"],
      ["1N4AL3AP8FC481444", "AD9005"],
      ["1N4AL3APXFC481445", "AD9006"],
      ["1N4AL3AP1FC481446", "AD9007"],
      ["1N4AL3AP3FC481447", "AD9008"],
      ["1N4AL3AP5FC481448", "AD9009"],
      ["1N4AL3AP7FC481449", "AD9010"],
    ] as const;

    const quarantinedVin = "5NMS23AD5KH012345";

    const pages = {
      [`${ORIGIN}/about-us/`]: dentonDoc(
        "<div>Denton Auto Salvage is a second-generation family-owned business established in 1965. We moved all of our inventory to our Carbondale store at 14580 S Topeka Ave in Carbondale KS 66414.</div>",
      ),
      [`${ORIGIN}/contact/`]: dentonDoc(
        `<div>14580 South Topeka Ave Carbondale, KS 66414 785-437-2223</div><iframe src="https://www.google.com/maps/embed?pb=!2d-95.686134!3d38.80331100000001!Denton%20Auto%20Salvage%20Inc"></iframe>`,
      ),
      [`${ORIGIN}/used-parts/makes/`]: dentonDoc(
        `<div id="iiscont"><div class="iisMakesMenu"><a href="${ORIGIN}/used-parts/HYUNDAI">HYUNDAI <span class="badge">1</span></a><a href="${ORIGIN}/used-parts/NISSAN">NISSAN <span class="badge">9</span></a></div></div>`,
      ),
      [`${ORIGIN}/used-parts/HYUNDAI/`]: dentonDoc(
        `<div id="iiscont"><div id="menumodellist"><a href="${ORIGIN}/used-parts/HYUNDAI/SANTA_FE/">SANTA FE <span class="badge">1</span></a></div></div>`,
      ),
      [`${ORIGIN}/used-parts/NISSAN/`]: dentonDoc(
        `<div id="iiscont"><div id="menumodellist"><a href="${ORIGIN}/used-parts/NISSAN/ALTIMA/">ALTIMA <span class="badge">9</span></a><a href="${ORIGIN}/used-parts/NISSAN/SENTRA/">SENTRA <span class="badge">0</span></a></div></div>`,
      ),
      [`${ORIGIN}/iislatestarrivals/`]: dentonDoc(
        `<div class="card-deck"><div class="card-price"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/ks12/images/AD9001/AD9001_1.jpg" /><div class="car-details"><b>Stock:</b> AD9001<br/><b>Year:</b> 2015<br/><b>Make/Model:</b> NISSAN/DATSUN ALTIMA<br/><b>VIN:</b> ${arrivalVin}<br/><b>Enter Date:</b> 2026-12-28<br/></div><a href="${ORIGIN}/used-parts/NISSAN.DATSUN/ALTIMA/AD9001/2015">See Parts</a></div></div>`,
      ),
      [`${ORIGIN}/used-parts/HYUNDAI/SANTA_FE/`]: dentonDoc(
        `<div id="iiscont"><div class="card-price"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/ks12/images/AD80068/AD80068_1.jpg" /><div class="car-details"><b>Stock:</b> AD80068<br/><b>Year:</b> 2019<br/><b>Make/Model:</b> HYUNDAI SANTA FE<br/><b>VIN:</b> ${quarantinedVin}<br/></div><a href="${ORIGIN}/used-parts/HYUNDAI/SANTA_FE/AD80068/2019">See Parts</a></div></div>`,
      ),
      [`${ORIGIN}/used-parts/NISSAN/ALTIMA/`]: dentonDoc(
        `<div id="iiscont">${altimaVins
          .map(
            ([vin, stk]) =>
              `<div class="card-price"><div class="car-details"><b>Stock:</b> ${stk}<br/><b>Year:</b> 2015<br/><b>Make/Model:</b> NISSAN ALTIMA<br/><b>VIN:</b> ${vin}<br/></div><a href="${ORIGIN}/used-parts/NISSAN/ALTIMA/${stk}/2015">See Parts</a></div>`,
          )
          .join("")}</div>`,
      ),
      [`${ORIGIN}/used-parts/NISSAN/SENTRA/`]: dentonDoc(
        `<div id="iiscont"><div>No Results Found. Try Browsing Our Parts Or Search Again</div></div>`,
      ),
    };

    const recording: RecordedRun = {
      source: "denton",
      day: "2026-12-29",
      runId: "denton-test",
      pages: Object.entries(pages).map(([url, bodyText]) => ({
        envelope: {
          version: 1,
          source: "denton",
          day: "2026-12-29",
          runId: "denton-test",
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    };

    const testDef = {
      ...DENTON_SOURCE,
      yards:
        DENTON_SOURCE.yards.kind === "static"
          ? {
              kind: "static" as const,
              yards: DENTON_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
            }
          : DENTON_SOURCE.yards,
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: testDef,
        recording,
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(10);
    expect(res.vehicles[0]?.vehicle.vin).toBe(arrivalVin);
    expect(res.vehicles[0]?.vehicle.make).toBe("Nissan");
    expect(res.vehicles.some((v) => v.vehicle.vin === quarantinedVin)).toBe(false);
    expect(
      res.rejectedDetails.some((r) => r.reason.includes("preserved-failed-native-destination")),
    ).toBe(true);
  });
});
