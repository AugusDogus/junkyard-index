import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { EngineLimits } from "../engine/limits.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import { createHttpTransportAdapter, type FetchLike } from "../engine/transport.ts";
import { createInMemoryPartStore, replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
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

  test("recovers across a 3-minute HTTP 503 outage and a solo-origin network drop", async () => {
    const vin = "1HGCM82633A004352";

    const pages = new Map<string, string>([
      [`${ORIGIN}/`, aplusDoc("<div>Welcome</div>")],
      [
        `${ORIGIN}/parts/makes/`,
        aplusDoc(
          `<div id="iiscont"><div class="iisMakesMenu"><a class="iis-center-block" href="/parts/HONDA">HONDA <span class="badge">1</span></a></div></div>`,
        ),
      ],
      [
        `${ORIGIN}/parts/HONDA`,
        aplusDoc(
          `<div id="iiscont"><a class="iis-center-block" href="/parts/HONDA/ACCORD">ACCORD <span class="badge">1</span></a></div>`,
        ),
      ],
      [
        `${ORIGIN}/latest-arrivals/`,
        aplusDoc(
          `<div class="card-deck"><div class="card-price"><div class="card-img"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/qq91/images/2900/2900_1.jpg" /></div><div class="car-details"><b>Stock:</b> 2900<br/><b>Year:</b> 2003<br/><b>Make/Model:</b> HONDA ACCORD<br/><b>VIN:</b> ${vin}<br/><b>Enter Date:</b> 2026-12-27<br/></div><a href="/parts/HONDA/ACCORD/2900/2003">See Parts</a><button data-vehicle="2003 HONDA ACCORD - VIN ${vin}">Inquire</button></div></div>`,
          "Latest Arrivals | A Plus Auto LLC",
        ),
      ],
      [
        `${ORIGIN}/parts/HONDA/ACCORD`,
        aplusDoc(
          `<div id="iiscont"><p>Some vehicles may not show parts available if we haven't parted them out yet.</p><div class="card-deck"><div class="card-price"><div class="card-img"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/qq91/images/2900/2900_1.jpg" /></div><div class="car-details"><b>Stock:</b> 2900<br/><b>Year:</b> 2003<br/><b>Make/Model:</b> HONDA ACCORD<br/><b>VIN:</b> ${vin}<br/></div><a href="/parts/HONDA/ACCORD/2900/2003">See Parts</a><button data-vehicle="2003 HONDA ACCORD - VIN ${vin}">Inquire</button></div></div></div>`,
        ),
      ],
    ]);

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

    const runFaultScenario = async (mode: "503-3min" | "network-drop") => {
      const t0 = 1_700_000_000_000;
      let nowMs = t0;
      const outageEndMs = mode === "503-3min" ? t0 + 3 * 60_000 : t0 + 60_000;

      const faultFetch: FetchLike = async (input) => {
        const url = String(input);

        if (url === `${ORIGIN}/parts/HONDA/ACCORD` && nowMs < outageEndMs) {
          if (mode === "network-drop") throw new TypeError("ECONNRESET");

          return new Response("Service Unavailable", {
            status: 503,
            headers: { "content-type": "text/html" },
          });
        }

        const body = pages.get(url);

        return body !== undefined
          ? new Response(body, { status: 200, headers: { "content-type": "text/html" } })
          : new Response("Not Found", { status: 404, headers: { "content-type": "text/html" } });
      };

      const store = createInMemoryPartStore();

      const transports = {
        adapters: new Map([["http" as const, createHttpTransportAdapter(faultFetch)]]),
      };

      let cursor = null;
      let deferCount = 0;
      let finalOutcome: ChunkRunOutcome | null = null;

      for (let i = 0; i < 10; i += 1) {
        const out: ChunkRunOutcome = await Effect.runPromise(
          runEngineChunk({
            definition: testDef,
            day: "2026-12-29",
            runId: `aplus-${mode}`,
            cursor,
            partStore: store,
            transports,
            now: () => nowMs,
            sleep: () => Effect.void,
          }),
        );

        finalOutcome = out;

        if (ChunkRunOutcome.$is("Defer")(out)) {
          deferCount += 1;
          cursor = out.cursor;
          nowMs += out.deferMs;
        } else if (ChunkRunOutcome.$is("Continue")(out)) {
          cursor = out.cursor;
        } else {
          break;
        }
      }

      return { deferCount, finalOutcome, nowMs, outageEndMs };
    };

    const out503 = await runFaultScenario("503-3min");

    expect(out503.deferCount).toBe(3);
    expect(out503.nowMs).toBeGreaterThanOrEqual(out503.outageEndMs);
    expect(
      out503.finalOutcome !== null && ChunkRunOutcome.$is("Complete")(out503.finalOutcome),
    ).toBe(true);

    const outNet = await runFaultScenario("network-drop");

    expect(outNet.deferCount).toBe(1);
    expect(
      outNet.finalOutcome !== null && ChunkRunOutcome.$is("Complete")(outNet.finalOutcome),
    ).toBe(true);
  });
});
