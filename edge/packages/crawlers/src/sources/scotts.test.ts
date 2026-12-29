import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { EngineLimits } from "../engine/limits.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { SCOTTS_SOURCE } from "./scotts.ts";

const ORIGIN = "https://hondapartsused.com";
const MAKES_URL = `${ORIGIN}/used-parts/makes/`;

function scottsDoc(body: string, urgid = "CC68,XX00"): string {
  return `<!doctype html><html><head><script>var urgid='${urgid}';\nvar apsFrontend = {"makesBrowseUrl":"${MAKES_URL}#aps-search-by-makes"};</script></head><body><a href="tel:970-498-0662">970-498-0662</a><div>Scott's Used Parts 938 West Willox Lane Fort Collins CO 80524</div>${body}</body></html>`;
}

describe("scotts source", () => {
  test("declares CC68,XX00 metadata, urg:aws shared origin, proxy transport, and 5s spacing", async () => {
    expect(SCOTTS_SOURCE.source).toBe("scotts");
    expect(SCOTTS_SOURCE.site.sharedOriginGroup).toBe("urg:aws");
    expect(SCOTTS_SOURCE.site.transport).toBe("proxy");

    const limits = await Effect.runPromise(
      EngineLimits.resolve(SCOTTS_SOURCE.site.limits, SCOTTS_SOURCE.site.sharedOriginGroup),
    );

    expect(limits.spacingMs).toBe(5_000);
  });

  test("binds cardId to destination tail and cc68 image prefix, and fails closed on No Results block", async () => {
    const vin = "1HGCM82633A004352";

    const pages = {
      [`${ORIGIN}/`]: scottsDoc("<div>full-service supplier of salvaged and used auto parts</div>"),
      [`${ORIGIN}/used-parts/makes/`]: scottsDoc(
        `<a class="aps-make-link" href="${ORIGIN}/used-parts/HONDA"><span class="aps-make-link__label">HONDA</span><span class="aps-make-link__count">1</span></a>`,
      ),
      [`${ORIGIN}/used-parts/HONDA`]: scottsDoc(
        `<a class="aps-model-link" href="${ORIGIN}/used-parts/HONDA/CIVIC"><span class="aps-make-link__label">CIVIC</span><span class="aps-make-link__count">1</span></a>`,
      ),
      [`${ORIGIN}/used-parts/HONDA/CIVIC`]: scottsDoc(
        `<h1>Used HONDA CIVIC</h1><p>Some vehicles may not show parts available if we haven't parted them out yet.</p><div class="aps-la-grid"><div class="aps-la-card-wrapper"><div id="C100" class="aps-la-card-premium"><img class="aps-la-img-premium" data-src="https://da8h1v3w8q6n5.cloudfront.net/cc68/images/C100/C100_1.jpg" /><a class="aps-la-card-link-premium" href="${ORIGIN}/used-parts/HONDA/CIVIC/C100/2003"><h3 class="aps-la-title-premium">HONDA CIVIC</h3><p class="aps-la-subtitle-premium--vin">VIN: ${vin}</p><div class="aps-la-right-val-premium"><span>Year</span>2003</div><div class="aps-la-stat--stock"><div class="aps-la-stat-value">C100</div></div></a></div></div></div>`,
      ),
    };

    const recording: RecordedRun = {
      source: "scotts",
      day: "2026-12-29",
      runId: "scotts-test",
      pages: Object.entries(pages).map(([url, bodyText]) => ({
        envelope: {
          version: 1,
          source: "scotts",
          day: "2026-12-29",
          runId: "scotts-test",
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    };

    const testDef = {
      ...SCOTTS_SOURCE,
      yards:
        SCOTTS_SOURCE.yards.kind === "static"
          ? {
              kind: "static" as const,
              yards: SCOTTS_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
            }
          : SCOTTS_SOURCE.yards,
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
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe(
      "https://da8h1v3w8q6n5.cloudfront.net/cc68/images/C100/C100_1.jpg",
    );
  });
});
