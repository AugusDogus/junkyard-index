import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { EngineLimits } from "../engine/limits.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import { createHttpTransportAdapter, type FetchLike } from "../engine/transport.ts";
import { createInMemoryPartStore, replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { PRATT_SOURCE } from "./pratt.ts";

const ORIGIN = "https://prattsautosalvage.com";

function prattDoc(body: string, title = "Pratt's Auto Salvage", urgid = "AR18"): string {
  return `<!doctype html><html><head><title>${title}</title><script>var urgid='${urgid}';</script></head><body>${body}</body></html>`;
}

describe("pratt source", () => {
  test("declares AR18 metadata, urg:66.42.115.19 shared group, bot UA profile, urg_hc cookie, and 3.5s spacing", async () => {
    expect(PRATT_SOURCE.source).toBe("pratt");
    expect(PRATT_SOURCE.site.sharedOriginGroup).toBe("urg:66.42.115.19");
    expect(PRATT_SOURCE.site.transport).toBe("http");
    expect(PRATT_SOURCE.site.userAgentProfile).toBe("bot");

    const started = PRATT_SOURCE.start();

    expect(started.pages[0]?.extraHeaders?.Cookie).toBe("urg_hc=1");

    const limits = await Effect.runPromise(
      EngineLimits.resolve(PRATT_SOURCE.site.limits, PRATT_SOURCE.site.sharedOriginGroup),
    );

    expect(limits.spacingMs).toBe(3_500);
  });

  test("rewrites _-and_ Chrysler route to _&_ and validates _and__ donor link, while holding on urg_hc interstitial", async () => {
    const vin = "2C4RC1CG6CR124992";

    const pages = {
      [`${ORIGIN}/`]: prattDoc("<div>Pratt's Auto Salvage 170 Industrial Dr Hoxie AR 72433</div>"),
      [`${ORIGIN}/parts/makes/`]: prattDoc(
        `<div id="iiscont"><div class="iisMakesMenu"><a href="${ORIGIN}/parts/CHRYSLER">CHRYSLER <span class="badge">1</span></a><a href="${ORIGIN}/parts/DAEWOO">DAEWOO <span class="badge">0</span></a></div></div>`,
      ),
      [`${ORIGIN}/parts/CHRYSLER`]: prattDoc(
        `<div id="iiscont"><div id="menumodellist"><a href="${ORIGIN}/parts/CHRYSLER/TOWN_-and_COUNTRY/">TOWN &amp; COUNTRY <span class="badge">1</span></a></div></div>`,
      ),
      [`${ORIGIN}/parts/DAEWOO`]: prattDoc(
        `<div id="iiscont"><h3>No Results Found. Try Browsing Our Parts Or Search Again</h3></div>`,
      ),
      [`${ORIGIN}/latest-arrivals/`]: prattDoc(
        `<div class="card-deck"><div class="card-price"><div class="card-img"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/ar18/images/J60658/J60658_1.jpg" /></div><div class="car-details"><b>Stock:</b> J60658<br/><b>Year:</b> 2012<br/><b>Make/Model:</b> CHRYSLER TOWN &amp; COUNTRY<br/><b>VIN:</b> ${vin}<br/><b>Enter Date:</b> 2026-12-26<br/></div><a href="//prattsautosalvage.com/parts/CHRYSLER/TOWN_and__COUNTRY/J60658/2012">See Parts</a><button data-vehicle="2012 CHRYSLER TOWN &amp; COUNTRY - VIN ${vin}">Inquire</button></div></div>`,
        "Latest Arrivals | Pratt's Auto Salvage",
      ),
      [`${ORIGIN}/parts/CHRYSLER/TOWN_&_COUNTRY/`]: prattDoc(
        `<div id="iiscont"><div class="card-deck"><div class="card-price"><div class="card-img"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/ar18/images/J60658/J60658_1.jpg" /></div><div class="car-details"><b>Stock:</b> J60658<br/><b>Year:</b> 2012<br/><b>Make/Model:</b> CHRYSLER TOWN &amp; COUNTRY<br/><b>VIN:</b> ${vin}<br/></div><a href="//prattsautosalvage.com/parts/CHRYSLER/TOWN_and__COUNTRY/J60658/2012">See Parts</a><button data-vehicle="2012 CHRYSLER TOWN &amp; COUNTRY - VIN ${vin}">Inquire</button></div></div></div>`,
      ),
    };

    const recording: RecordedRun = {
      source: "pratt",
      day: "2026-12-29",
      runId: "pratt-test",
      pages: Object.entries(pages).map(([url, bodyText]) => ({
        envelope: {
          version: 1,
          source: "pratt",
          day: "2026-12-29",
          runId: "pratt-test",
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    };

    const testDef = {
      ...PRATT_SOURCE,
      yards:
        PRATT_SOURCE.yards.kind === "static"
          ? {
              kind: "static" as const,
              yards: PRATT_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
            }
          : PRATT_SOURCE.yards,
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
    expect(res.vehicles[0]?.vehicle.vin).toBe(vin);
    expect(res.vehicles[0]?.vehicle.model).toBe("TOWN & COUNTRY");

    // Verify urg_hc cookie interstitial fails closed as owner-or-config-changed.
    const interstitialFetch: FetchLike = async () =>
      new Response(
        `<html><head><script>document.cookie="urg_hc=1";</script></head><body></body></html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" },
        },
      );

    const held = await Effect.runPromise(
      runEngineChunk({
        definition: testDef,
        day: "2026-12-29",
        runId: "pratt-interstitial",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: {
          adapters: new Map([["http", createHttpTransportAdapter(interstitialFetch)]]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(held)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(held)) {
      const heldYard = held.outcomes[0];

      expect(heldYard !== undefined && VerifiedYardOutcomes.$is("KeptYard")(heldYard)).toBe(true);

      if (heldYard !== undefined && VerifiedYardOutcomes.$is("KeptYard")(heldYard)) {
        expect(heldYard.reason).toBe("owner-or-config-changed");
      }
    }
  });

  test("sends JunkyardIndex/1.0 UA and merges Cookie without duplicate case-variant headers", async () => {
    const seenHeaders: Record<string, string>[] = [];

    const captureFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const rawHeaders = init?.headers;

      if (
        rawHeaders !== undefined &&
        !(rawHeaders instanceof Headers) &&
        !Array.isArray(rawHeaders)
      ) {
        seenHeaders.push({ ...rawHeaders });
      }

      if (url === `${ORIGIN}/`) {
        return new Response(
          prattDoc("<div>Pratt's Auto Salvage 170 Industrial Dr Hoxie AR 72433</div>"),
          {
            status: 200,
            headers: {
              "content-type": "text/html",
              "set-cookie": "sid=abc123; Path=/",
            },
          },
        );
      }

      return new Response(
        prattDoc(
          `<div id="iiscont"><div class="iisMakesMenu"><a href="${ORIGIN}/parts/DAEWOO">DAEWOO <span class="badge">0</span></a></div></div>`,
        ),
        { status: 200, headers: { "content-type": "text/html" } },
      );
    };

    await Effect.runPromise(
      runEngineChunk({
        definition: PRATT_SOURCE,
        day: "2026-12-29",
        runId: "pratt-headers",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: {
          adapters: new Map([["http", createHttpTransportAdapter(captureFetch)]]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(seenHeaders.length).toBeGreaterThanOrEqual(2);
    expect(seenHeaders[0]?.["user-agent"]).toBe("JunkyardIndex/1.0");
    expect(seenHeaders[0]?.cookie).toBe("urg_hc=1");
    expect(Object.keys(seenHeaders[0] ?? {}).filter((k) => k.toLowerCase() === "cookie")).toEqual([
      "cookie",
    ]);
    expect(seenHeaders[1]?.cookie).toBe("urg_hc=1; sid=abc123");
    expect(Object.keys(seenHeaders[1] ?? {}).filter((k) => k.toLowerCase() === "cookie")).toEqual([
      "cookie",
    ]);
  });
});
