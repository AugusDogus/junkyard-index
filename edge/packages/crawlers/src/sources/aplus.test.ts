import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { EngineLimits } from "../engine/limits.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { APLUS_SOURCE } from "./aplus.ts";

const ORIGIN = "https://aplusauto.parts";

function aplusDoc(body: string, title = "A Plus Auto LLC", urgid = "QQ91"): string {
  return `<!doctype html><html><head><title>${title}</title><script>var urgid='${urgid}';</script></head><body><a href="tel:+1-859-710-6294">859-710-6294</a><div>A Plus Auto LLC 2125 Catnip Hill Rd Nicholasville, KY 40356</div>${body}</body></html>`;
}

describe("aplus source", () => {
  test("declares QQ91 metadata, http transport, 40s timeout, and 3.7s spacing", async () => {
    expect(APLUS_SOURCE.source).toBe("aplus");
    expect(APLUS_SOURCE.site.transport).toBe("http");

    const limits = await Effect.runPromise(
      EngineLimits.resolve(APLUS_SOURCE.site.limits, APLUS_SOURCE.site.sharedOriginGroup),
    );

    expect(limits.requestTimeoutMs).toBe(40_000);
    expect(limits.spacingMs).toBe(3_700);
  });

  test("resolves arrival make alias via route label and extracts qq91 photo and Enter Date", async () => {
    const vin = "3N1AB9CV1TY252542";

    const pages = {
      [`${ORIGIN}/`]: aplusDoc("<div>Welcome</div>"),
      [`${ORIGIN}/parts/makes/`]: aplusDoc(
        `<div id="iiscont"><div class="iisMakesMenu"><a class="iis-center-block" href="/parts/NISSAN">NISSAN <span class="badge">0</span></a></div></div>`,
      ),
      [`${ORIGIN}/parts/NISSAN`]: aplusDoc(
        `<div id="iiscont"><a class="iis-center-block" href="/parts/NISSAN/SENTRA">SENTRA <span class="badge">0</span></a></div>`,
      ),
      [`${ORIGIN}/latest-arrivals/`]: aplusDoc(
        `<div class="card-deck"><div class="card-price"><div class="card-img"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/qq91/images/2898/2898_1.jpg" /></div><div class="car-details"><b>Stock:</b> 2898<br/><b>Year:</b> 2026<br/><b>Make/Model:</b> NISSAN/DATSUN SENTRA<br/><b>VIN:</b> ${vin}<br/><b>Enter Date:</b> 2026-11-16<br/></div><a href="/parts/NISSAN.DATSUN/SENTRA/2898/2026">See Parts</a><button data-vehicle="2026 NISSAN/DATSUN SENTRA - VIN ${vin}">Inquire</button></div></div>`,
        "Latest Arrivals | A Plus Auto LLC",
      ),
      [`${ORIGIN}/parts/NISSAN/SENTRA`]: aplusDoc(
        `<h1>Used NISSAN SENTRA Parts</h1><div id="iiscont"><h3>No Results Found. Try Browsing Our Parts Or Search Again</h3></div>`,
      ),
    };

    const recording: RecordedRun = {
      source: "aplus",
      day: "2026-12-29",
      runId: "aplus-test",
      pages: Object.entries(pages).map(([url, bodyText]) => ({
        envelope: {
          version: 1,
          source: "aplus",
          day: "2026-12-29",
          runId: "aplus-test",
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    };

    const testDef = {
      ...APLUS_SOURCE,
      yards:
        APLUS_SOURCE.yards.kind === "static"
          ? {
              kind: "static" as const,
              yards: APLUS_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
            }
          : APLUS_SOURCE.yards,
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
    expect(res.vehicles[0]?.vehicle.make).toBe("Nissan");
    expect(res.vehicles[0]?.vehicle.model).toBe("SENTRA");
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-11-16");
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe(
      "https://da8h1v3w8q6n5.cloudfront.net/qq91/images/2898/2898_1.jpg",
    );
  });
});
