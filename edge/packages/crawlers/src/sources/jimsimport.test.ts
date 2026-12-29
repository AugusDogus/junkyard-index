import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { EngineLimits } from "../engine/limits.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { JIMSIMPORT_SOURCE } from "./jimsimport.ts";

const ORIGIN = "https://jimsimport.com";

function jimsDoc(body: string, urgid = "NN38"): string {
  return `<!doctype html><html><head><script>var urgid='${urgid}';</script></head><body>${body}</body></html>`;
}

describe("jimsimport source", () => {
  test("declares NN38 metadata, urg:aws shared origin, proxy transport, and 3.5s spacing", async () => {
    expect(JIMSIMPORT_SOURCE.source).toBe("jimsimport");
    expect(JIMSIMPORT_SOURCE.site.sharedOriginGroup).toBe("urg:aws");
    expect(JIMSIMPORT_SOURCE.site.transport).toBe("proxy");

    const limits = await Effect.runPromise(
      EngineLimits.resolve(JIMSIMPORT_SOURCE.site.limits, JIMSIMPORT_SOURCE.site.sharedOriginGroup),
    );

    expect(limits.spacingMs).toBe(3_500);
  });

  test("parses menu-list-id directories, handles confirmed-empty model, and defers mid-crawl 502", async () => {
    const vin = "1HGCM82633A004352";

    const pages: readonly [string, number, string][] = [
      [
        `${ORIGIN}/contact/`,
        200,
        jimsDoc("<div>Jims Import Auto Salvage 3636 DeSoto Rd Sebring 33870 863-471-1177</div>"),
      ],
      [
        `${ORIGIN}/used-parts/makes`,
        200,
        jimsDoc(
          `<div id="iiscont"><div class="aps-parts-main" data-type="makes"><div class="iisMakesMenu"><li id="ALFA_ROMEO"><a href="${ORIGIN}/used-parts/ALFA_ROMEO"><span class="aps-make-link__label">ALFA ROMEO</span><span class="badge">1</span></a></li></div></div></div>`,
        ),
      ],
      [`${ORIGIN}/used-parts/ALFA_ROMEO`, 502, "Bad Gateway"],
      [
        `${ORIGIN}/used-parts/ALFA_ROMEO`,
        200,
        jimsDoc(
          `<div id="iiscont"><div class="aps-parts-main" data-type="models"><div id="menumodellist"><li id="ALFA_ROMEO_GIULIA"><a href="${ORIGIN}/used-parts/ALFA_ROMEO/ALFA_ROMEO_GIULIA"><span class="aps-make-link__label">ALFA ROMEO GIULIA</span><span class="badge">1</span></a></li><li id="SPIDER"><a href="${ORIGIN}/used-parts/ALFA_ROMEO/SPIDER"><span class="aps-make-link__label">SPIDER</span><span class="badge">0</span></a></li></div></div></div>`,
        ),
      ],
      [
        `${ORIGIN}/used-parts/ALFA_ROMEO/ALFA_ROMEO_GIULIA`,
        200,
        jimsDoc(
          `<div id="iiscont"><div class="aps-parts-main" data-type="vehicles"><div class="aps-la-grid"><div id="22A001" class="aps-la-card-premium"><div class="aps-la-img-wrap-premium"><img src="https://da8h1v3w8q6n5.cloudfront.net/nn38/images/22A001/22A001_1.jpg" /></div><div class="aps-la-car-details"><a class="aps-la-card-link-premium" href="${ORIGIN}/used-parts/ALFA_ROMEO/ALFA_ROMEO_GIULIA/22A001/2018"><h3 class="aps-la-title-premium">ALFA ROMEO GIULIA</h3><p class="aps-la-subtitle-premium--vin">VIN: ${vin}</p><div class="aps-la-right-val-premium">Year 2018</div><div class="aps-la-stat--stock"><div class="aps-la-stat-value">22A001</div></div></a></div></div></div></div></div>`,
        ),
      ],
      [
        `${ORIGIN}/used-parts/ALFA_ROMEO/SPIDER`,
        200,
        jimsDoc(
          `<div id="iiscont"><div class="aps-parts-main" data-type="vehicles"><div>Sorry Not Found On The Website, But We Can Get It!</div></div></div>`,
        ),
      ],
    ];

    const recording: RecordedRun = {
      source: "jimsimport",
      day: "2026-12-29",
      runId: "jims-test",
      pages: pages.map(([url, status, bodyText]) => ({
        envelope: {
          version: 1,
          source: "jimsimport",
          day: "2026-12-29",
          runId: "jims-test",
          request: { method: "GET", url },
          response: { status, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    };

    const testDef = {
      ...JIMSIMPORT_SOURCE,
      yards:
        JIMSIMPORT_SOURCE.yards.kind === "static"
          ? {
              kind: "static" as const,
              yards: JIMSIMPORT_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
            }
          : JIMSIMPORT_SOURCE.yards,
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: testDef,
        recording,
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.deferCount).toBe(1);
    expect(res.vehicles).toHaveLength(1);
    expect(res.vehicles[0]?.vehicle.make).toBe("Alfa Romeo");
    expect(res.vehicles[0]?.vehicle.model).toBe("GIULIA");
  });
});
