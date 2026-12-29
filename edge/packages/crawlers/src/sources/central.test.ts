import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { EngineLimits } from "../engine/limits.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import { createHttpTransportAdapter, type FetchLike } from "../engine/transport.ts";
import { createInMemoryPartStore, replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { CENTRAL_SOURCE } from "./central.ts";

const ORIGIN = "https://centralautoliq.com";

function centralDoc(body: string, urgid = "DD15"): string {
  return `<!doctype html><html><head><script>var urgid='${urgid}';</script></head><body><a href="tel:973-827-3696">973-827-3696</a><div>Central Auto Liquidators</div>${body}</body></html>`;
}

describe("central source", () => {
  test("declares DD15 metadata, urg:aws shared origin, proxy transport, and 3.5s spacing", async () => {
    expect(CENTRAL_SOURCE.source).toBe("central");
    expect(CENTRAL_SOURCE.site.sharedOriginGroup).toBe("urg:aws");
    expect(CENTRAL_SOURCE.site.transport).toBe("proxy");

    const limits = await Effect.runPromise(
      EngineLimits.resolve(CENTRAL_SOURCE.site.limits, CENTRAL_SOURCE.site.sharedOriginGroup),
    );

    expect(limits.spacingMs).toBe(3_500);
    expect(CENTRAL_SOURCE.yards.kind).toBe("static");
  });

  test("decodes J&amp;V HTML entity stock and preserves DD15 photo URL", async () => {
    const vin = "19UDE2F36GA004352";

    const pages = {
      [`${ORIGIN}/`]: centralDoc(
        `<div>245 Davis Road Franklin NJ 07416 On-Site</div><a href="${ORIGIN}/used-parts/">Browse</a>`,
      ),
      [`${ORIGIN}/used-parts/`]: centralDoc(
        `<a class="aps-make-link" href="${ORIGIN}/used-parts/ACURA"><span class="aps-make-link__label">ACURA</span><span class="aps-make-link__count">1</span></a>`,
      ),
      [`${ORIGIN}/used-parts/ACURA`]: centralDoc(
        `<a class="aps-model-link" href="${ORIGIN}/used-parts/ACURA/ILX"><span class="aps-make-link__label">ILX</span><span class="aps-make-link__count">1</span></a>`,
      ),
      [`${ORIGIN}/used-parts/ACURA/ILX`]: centralDoc(
        `<h1>Used ACURA ILX</h1><div class="aps-la-grid"><div class="aps-la-card-wrapper"><div class="aps-la-card-premium"><img class="aps-la-img-premium" data-src="https://da8h1v3w8q6n5.cloudfront.net/dd15/images/J&amp;V/J&amp;V_1.jpg" /><a class="aps-la-card-link-premium" href="${ORIGIN}/used-parts/ACURA/ILX/J&amp;V/2016"><h3 class="aps-la-title-premium">ACURA ILX</h3><p class="aps-la-subtitle-premium--vin">VIN: ${vin}</p><div class="aps-la-right-val-premium"><span>Year</span>2016</div><div class="aps-la-stat--stock"><div class="aps-la-stat-value">J&amp;V</div></div></a></div></div></div>`,
      ),
    };

    const recording: RecordedRun = {
      source: "central",
      day: "2026-12-29",
      runId: "central-jv",
      pages: Object.entries(pages).map(([url, bodyText]) => ({
        envelope: {
          version: 1,
          source: "central",
          day: "2026-12-29",
          runId: "central-jv",
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    };

    const testDef = {
      ...CENTRAL_SOURCE,
      yards:
        CENTRAL_SOURCE.yards.kind === "static"
          ? {
              kind: "static" as const,
              yards: CENTRAL_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
            }
          : CENTRAL_SOURCE.yards,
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
    expect(res.vehicles[0]?.vehicle.stockNumber).toBe("J&V");
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe(
      "https://da8h1v3w8q6n5.cloudfront.net/dd15/images/J&V/J&V_1.jpg",
    );
  });

  test("defers mid-crawl HTTP 403 while failing wrong urgid", async () => {
    const fetch403: FetchLike = async (input) => {
      const url = String(input);

      if (url === `${ORIGIN}/`) {
        return new Response(
          centralDoc(
            `<div>245 Davis Road Franklin NJ 07416 On-Site</div><a href="${ORIGIN}/used-parts/">Browse</a>`,
          ),
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }

      return new Response("Forbidden", { status: 403, headers: { "content-type": "text/html" } });
    };

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition: CENTRAL_SOURCE,
        day: "2026-12-29",
        runId: "central-403",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: {
          adapters: new Map([["proxy", createHttpTransportAdapter(fetch403)]]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Defer")(outcome)).toBe(true);
  });

  test("defers a single shared-origin socket drop and completes on resume", async () => {
    const vin = "19UDE2F36GA004352";

    const pages = new Map<string, string>([
      [
        `${ORIGIN}/`,
        centralDoc(
          `<div>245 Davis Road Franklin NJ 07416 On-Site</div><a href="${ORIGIN}/used-parts/">Browse</a>`,
        ),
      ],
      [
        `${ORIGIN}/used-parts/`,
        centralDoc(
          `<a class="aps-make-link" href="${ORIGIN}/used-parts/ACURA"><span class="aps-make-link__label">ACURA</span><span class="aps-make-link__count">1</span></a>`,
        ),
      ],
      [
        `${ORIGIN}/used-parts/ACURA`,
        centralDoc(
          `<a class="aps-model-link" href="${ORIGIN}/used-parts/ACURA/ILX"><span class="aps-make-link__label">ILX</span><span class="aps-make-link__count">1</span></a>`,
        ),
      ],
      [
        `${ORIGIN}/used-parts/ACURA/ILX`,
        centralDoc(
          `<h1>Used ACURA ILX</h1><div class="aps-la-grid"><div class="aps-la-card-wrapper"><div class="aps-la-card-premium"><img class="aps-la-img-premium" data-src="https://da8h1v3w8q6n5.cloudfront.net/dd15/images/S1/S1_1.jpg" /><a class="aps-la-card-link-premium" href="${ORIGIN}/used-parts/ACURA/ILX/S1/2016"><h3 class="aps-la-title-premium">ACURA ILX</h3><p class="aps-la-subtitle-premium--vin">VIN: ${vin}</p><div class="aps-la-right-val-premium"><span>Year</span>2016</div><div class="aps-la-stat--stock"><div class="aps-la-stat-value">S1</div></div></a></div></div></div>`,
        ),
      ],
    ]);

    let droppedOnce = false;

    const flakyFetch: FetchLike = async (input) => {
      const url = String(input);

      if (url === `${ORIGIN}/used-parts/ACURA/ILX` && !droppedOnce) {
        droppedOnce = true;
        throw new TypeError("socket hang up");
      }

      const body = pages.get(url);

      return body !== undefined
        ? new Response(body, { status: 200, headers: { "content-type": "text/html" } })
        : new Response("Not Found", { status: 404, headers: { "content-type": "text/html" } });
    };

    const testDef = {
      ...CENTRAL_SOURCE,
      yards:
        CENTRAL_SOURCE.yards.kind === "static"
          ? {
              kind: "static" as const,
              yards: CENTRAL_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
            }
          : CENTRAL_SOURCE.yards,
    };

    const store = createInMemoryPartStore();

    const transports = {
      adapters: new Map([["proxy" as const, createHttpTransportAdapter(flakyFetch)]]),
    };

    const t0 = 1_700_000_000_000;

    const first = await Effect.runPromise(
      runEngineChunk({
        definition: testDef,
        day: "2026-12-29",
        runId: "central-socket-drop",
        cursor: null,
        partStore: store,
        transports,
        now: () => t0,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Defer")(first)).toBe(true);

    if (!ChunkRunOutcome.$is("Defer")(first)) return;

    const second = await Effect.runPromise(
      runEngineChunk({
        definition: testDef,
        day: "2026-12-29",
        runId: "central-socket-drop",
        cursor: first.cursor,
        partStore: store,
        transports,
        now: () => t0 + first.deferMs,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(second)).toBe(true);
  });
});
