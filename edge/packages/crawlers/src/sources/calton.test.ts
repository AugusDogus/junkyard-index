import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { EngineLimits } from "../engine/limits.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import { createHttpTransportAdapter, type FetchLike } from "../engine/transport.ts";
import { createInMemoryPartStore, replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { CALTON_SOURCE, CALTON_UNREACHABLE_MODEL_ROUTES } from "./calton.ts";

const ORIGIN = "https://caltonautoparts.com";

function caltonDoc(path: string, body: string, urgid = "MM28"): string {
  return `<!doctype html><html><head><link rel="canonical" href="${ORIGIN}${path}" /><script>var urgid='${urgid}';</script></head><body><div>Calton Auto Parts Recyclers 7491 Washington Blvd Elkridge MD 21075</div>${body}</body></html>`;
}

function caltonCard(params: {
  readonly stock: string;
  readonly vin: string;
  readonly year: number;
  readonly title: string;
  readonly href: string;
  readonly img?: string;
}): string {
  const imgSrc =
    params.img ??
    `https://da8h1v3w8q6n5.cloudfront.net/mm28/images/${params.stock}/${params.stock}_1.jpg`;

  return `<div id="${params.stock}" class="aps-la-card-premium"><div class="aps-la-img-wrap-premium"><img src="${imgSrc}" class="aps-la-img-premium" /></div><a href="${params.href}" class="aps-la-card-link-premium"><div class="aps-la-content-premium aps-la-car-details"><h3 class="aps-la-title-premium">${params.title}</h3><p class="aps-la-subtitle-premium--vin">VIN: ${params.vin}</p><div class="aps-la-right-val-premium"><span class="aps-la-field-label">Year</span>${params.year}</div><div class="aps-la-stat-premium aps-la-stat--stock"><div class="aps-la-stat-label">Stock</div><div class="aps-la-stat-value">${params.stock}</div></div></div></a><a href="${params.href}" class="aps-la-parts-btn">See Parts</a></div>`;
}

function makeRecording(pages: Readonly<Record<string, string>>): RecordedRun {
  return {
    source: "calton",
    day: "2026-12-28",
    runId: "calton-test",
    pages: Object.entries(pages).map(([url, bodyText]) => ({
      envelope: {
        version: 1,
        source: "calton",
        day: "2026-12-28",
        runId: "calton-test",
        request: { method: "GET", url },
        response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
      },
      bodyText,
    })),
  };
}

function withMinCount(min: number) {
  return {
    ...CALTON_SOURCE,
    yards:
      CALTON_SOURCE.yards.kind === "static"
        ? {
            kind: "static" as const,
            yards: CALTON_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: min })),
          }
        : CALTON_SOURCE.yards,
  };
}

describe("calton source", () => {
  test("declares MM28 metadata, urg:aws shared group, proxy transport, 3.5s spacing, and mid-crawl-only 403 deferral", async () => {
    expect(CALTON_SOURCE.source).toBe("calton");
    expect(CALTON_SOURCE.site.sharedOriginGroup).toBe("urg:aws");
    expect(CALTON_SOURCE.site.transport).toBe("proxy");

    const started = CALTON_SOURCE.start();

    expect(started.pages[0]?.url).toBe(`${ORIGIN}/parts/`);
    expect(started.pages[0]?.deferrableStatuses).toBeUndefined();
    expect(started.pages[0]?.extraHeaders?.Referer).toBe(`${ORIGIN}/`);

    const limits = await Effect.runPromise(
      EngineLimits.resolve(CALTON_SOURCE.site.limits, CALTON_SOURCE.site.sharedOriginGroup),
    );

    expect(limits.spacingMs).toBe(3_500);
    expect(limits.maxAttemptsPerPage).toBe(7);
    expect(limits.notReadMaxRatio).toBe(0.1);
  });

  test("handles Elementor slides, native empty Latest Arrivals, ampersand donor parent alias, and chunk resume", async () => {
    const vin = "2C4RC1CG6CR124992";

    const pages = {
      [`${ORIGIN}/`]: caltonDoc(
        "/",
        `<div class="elementor-pagination-position-inside elementor-widget-slides" data-widget_type="slides.default"></div><div class="aps-latest-arrivals"><p class="aps-la-no-results">No vehicles found.</p></div>`,
      ),
      [`${ORIGIN}/parts/`]: caltonDoc(
        "/parts/",
        `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/CHRYSLER" class="aps-make-link"><span class="aps-make-link__label">CHRYSLER</span><span class="aps-make-link__count">1</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHRYSLER`]: caltonDoc(
        "/parts/CHRYSLER",
        `<div id="menumodellist"><a href="${ORIGIN}/parts/CHRYSLER/TOWN_-and_COUNTRY" class="aps-model-link"><span class="aps-make-link__label">TOWN &amp; COUNTRY</span><span class="aps-make-link__count">1</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHRYSLER/TOWN_-and_COUNTRY`]: caltonDoc(
        "/parts/CHRYSLER/TOWN_-and_COUNTRY",
        `<div id="iiscont"><div class="aps-la-grid">${caltonCard({
          stock: "C1001",
          vin,
          year: 2012,
          title: "CHRYSLER TOWN &amp; COUNTRY",
          href: `${ORIGIN}/parts/CHRYSLER/TOWN_and__COUNTRY/C1001/2012`,
        })}</div></div>`,
      ),
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: {
          ...withMinCount(1),
          site: {
            ...CALTON_SOURCE.site,
            limits: {
              ...CALTON_SOURCE.site.limits,
              maxPagesPerChunk: { value: 2, reason: "Test multi-chunk cursor resume." },
            },
          },
        },
        recording: makeRecording(pages),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.chunksExecuted).toBeGreaterThanOrEqual(2);
    expect(res.vehicles).toHaveLength(1);
    expect(res.vehicles[0]?.vehicle.vin).toBe(vin);
    expect(res.vehicles[0]?.vehicle.model).toBe("TOWN & COUNTRY");
    expect(res.vehicles[0]?.vehicle.stockNumber).toBe("C1001");
  });

  test("holds yard on truncated badge coverage and quarantines cross-model VIN conflicts", async () => {
    const sharedVin = "1HGCM82633A004352";
    const cleanVin = "2C4RC1CG6CR124992";

    // Truncated model (badge 20, native empty aps-no-results__message) fails badge coverage floor.
    const truncatedPages = {
      [`${ORIGIN}/`]: caltonDoc(
        "/",
        `<div class="aps-latest-arrivals"><p class="aps-la-no-results">No vehicles found.</p></div>`,
      ),
      [`${ORIGIN}/parts/`]: caltonDoc(
        "/parts/",
        `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/CHEVROLET" class="aps-make-link"><span class="aps-make-link__label">CHEVROLET</span><span class="aps-make-link__count">20</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHEVROLET`]: caltonDoc(
        "/parts/CHEVROLET",
        `<div id="menumodellist"><a href="${ORIGIN}/parts/CHEVROLET/IMPALA" class="aps-model-link"><span class="aps-make-link__label">IMPALA</span><span class="aps-make-link__count">20</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHEVROLET/IMPALA`]: caltonDoc(
        "/parts/CHEVROLET/IMPALA",
        `<div id="iiscont"><div class="aps-no-results__message"><p>No Results.. Try Browsing Our Parts Or Search Again</p></div></div>`,
      ),
    };

    const truncatedRes = await Effect.runPromise(
      replayRecordedRun({
        definition: withMinCount(1),
        recording: makeRecording(truncatedPages),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(truncatedRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(truncatedRes.finalOutcome)) {
      const outcome = truncatedRes.finalOutcome.outcomes[0];

      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("claimed-total-mismatch");
      }
    }

    // Cross-model conflicting VIN is quarantined while clean VINs are published.
    const cleanVins = [
      cleanVin,
      "1FA6P8CF5H5300001",
      "1FA6P8CF7H5300002",
      "1FA6P8CF9H5300003",
      "1FA6P8CF0H5300004",
      "1FA6P8CF2H5300005",
      "1FA6P8CF4H5300006",
    ];

    const accordCleanCards = cleanVins
      .map((vin, idx) =>
        caltonCard({
          stock: `C20${10 + idx}`,
          vin,
          year: 2012,
          title: "HONDA ACCORD",
          href: `${ORIGIN}/parts/HONDA/ACCORD/C20${10 + idx}/2012`,
        }),
      )
      .join("");

    const conflictPages = {
      [`${ORIGIN}/`]: caltonDoc(
        "/",
        `<div class="aps-latest-arrivals"><p class="aps-la-no-results">No vehicles found.</p></div>`,
      ),
      [`${ORIGIN}/parts/`]: caltonDoc(
        "/parts/",
        `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/HONDA" class="aps-make-link"><span class="aps-make-link__label">HONDA</span><span class="aps-make-link__count">9</span></a></div>`,
      ),
      [`${ORIGIN}/parts/HONDA`]: caltonDoc(
        "/parts/HONDA",
        `<div id="menumodellist"><a href="${ORIGIN}/parts/HONDA/ACCORD" class="aps-model-link"><span class="aps-make-link__label">ACCORD</span><span class="aps-make-link__count">8</span></a><a href="${ORIGIN}/parts/HONDA/CIVIC" class="aps-model-link"><span class="aps-make-link__label">CIVIC</span><span class="aps-make-link__count">1</span></a></div>`,
      ),
      [`${ORIGIN}/parts/HONDA/ACCORD`]: caltonDoc(
        "/parts/HONDA/ACCORD",
        `<div id="iiscont"><div class="aps-la-grid">${caltonCard({
          stock: "C2001",
          vin: sharedVin,
          year: 2003,
          title: "HONDA ACCORD",
          href: `${ORIGIN}/parts/HONDA/ACCORD/C2001/2003`,
        })}${accordCleanCards}</div></div>`,
      ),
      [`${ORIGIN}/parts/HONDA/CIVIC`]: caltonDoc(
        "/parts/HONDA/CIVIC",
        `<div id="iiscont"><div class="aps-la-grid">${caltonCard({
          stock: "C2003",
          vin: sharedVin,
          year: 2004,
          title: "HONDA CIVIC",
          href: `${ORIGIN}/parts/HONDA/CIVIC/C2003/2004`,
        })}</div></div>`,
      ),
    };

    const conflictRes = await Effect.runPromise(
      replayRecordedRun({
        definition: {
          ...withMinCount(1),
          site: {
            ...CALTON_SOURCE.site,
            limits: {
              ...CALTON_SOURCE.site.limits,
              notReadMaxRatio: { value: 0.3, reason: "Allow test rejection ratio." },
            },
          },
        },
        recording: makeRecording(conflictPages),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(conflictRes.finalOutcome)).toBe(true);
    expect(conflictRes.vehicles.map((v) => v.vehicle.vin).sort()).toEqual([...cleanVins].sort());
    expect(conflictRes.vehicles.some((v) => v.vehicle.vin === sharedVin)).toBe(false);
  });

  test("defers mid-crawl HTTP 403/503 without failing the run", async () => {
    let modelCalls = 0;

    const fakeFetch: FetchLike = async (input) => {
      const url = String(input);

      if (url === `${ORIGIN}/parts/`) {
        return new Response(
          caltonDoc(
            "/parts/",
            `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/HONDA" class="aps-make-link"><span class="aps-make-link__label">HONDA</span><span class="aps-make-link__count">1</span></a></div>`,
          ),
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }

      if (url === `${ORIGIN}/parts/HONDA`) {
        modelCalls += 1;

        return new Response("Blocked", { status: 403, headers: { "content-type": "text/html" } });
      }

      return new Response("Not found", { status: 404 });
    };

    const proxyAdapter = {
      ...createHttpTransportAdapter(fakeFetch),
      kind: "proxy" as const,
      name: "test-proxy",
    };

    const out = await Effect.runPromise(
      runEngineChunk({
        definition: withMinCount(1),
        day: "2026-12-28",
        runId: "calton-403-defer",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["proxy", proxyAdapter]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(modelCalls).toBe(1);
    expect(ChunkRunOutcome.$is("Defer")(out)).toBe(true);

    if (ChunkRunOutcome.$is("Defer")(out)) {
      expect(out.httpStatus).toBe(403);
      expect(out.deferMs).toBe(10 * 60 * 1_000);
    }
  });

  test("enforces 99% badge coverage, rejects unallowlisted badged-empty models, and supports bare .aps-la-grid arrivals", async () => {
    expect(CALTON_UNREACHABLE_MODEL_ROUTES).toContain("/parts/CHEVROLET/CHEVROLET_PASS.");

    const cleanVin = "2C4RC1CG6CR124992";

    // Unallowlisted badged model (516 cards) returning native No Results holds Calton immediately
    // even when other models represent 96% of advertised badges.
    const badgedEmptyPages = {
      [`${ORIGIN}/`]: caltonDoc(
        "/",
        `<div class="aps-latest-arrivals"><p class="aps-la-no-results">No vehicles found.</p></div>`,
      ),
      [`${ORIGIN}/parts/`]: caltonDoc(
        "/parts/",
        `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/CHEVROLET" class="aps-make-link"><span class="aps-make-link__label">CHEVROLET</span><span class="aps-make-link__count">12900</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHEVROLET`]: caltonDoc(
        "/parts/CHEVROLET",
        `<div id="menumodellist"><a href="${ORIGIN}/parts/CHEVROLET/MALIBU" class="aps-model-link"><span class="aps-make-link__label">MALIBU</span><span class="aps-make-link__count">516</span></a><a href="${ORIGIN}/parts/CHEVROLET/IMPALA" class="aps-model-link"><span class="aps-make-link__label">IMPALA</span><span class="aps-make-link__count">12384</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHEVROLET/MALIBU`]: caltonDoc(
        "/parts/CHEVROLET/MALIBU",
        `<div id="iiscont"><div class="aps-no-results__message"><p>No Results.. Try Browsing Our Parts Or Search Again</p></div></div>`,
      ),
      [`${ORIGIN}/parts/CHEVROLET/IMPALA`]: caltonDoc(
        "/parts/CHEVROLET/IMPALA",
        `<div id="iiscont"><div class="aps-la-grid">${caltonCard({
          stock: "C3001",
          vin: cleanVin,
          year: 2012,
          title: "CHEVROLET IMPALA",
          href: `${ORIGIN}/parts/CHEVROLET/IMPALA/C3001/2012`,
        })}</div></div>`,
      ),
    };

    const badgedEmptyRes = await Effect.runPromise(
      replayRecordedRun({
        definition: withMinCount(1),
        recording: makeRecording(badgedEmptyPages),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(badgedEmptyRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(badgedEmptyRes.finalOutcome)) {
      const outcome = badgedEmptyRes.finalOutcome.outcomes[0];

      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("claimed-total-mismatch");
      }
    }

    // Bare .aps-la-grid on homepage arrivals (without .aps-latest-arrivals wrapper) parses cleanly.
    const bareGridArrivals = {
      [`${ORIGIN}/`]: caltonDoc(
        "/",
        `<div class="aps-la-grid">${caltonCard({
          stock: "C4001",
          vin: cleanVin,
          year: 2012,
          title: "CHEVROLET IMPALA",
          href: `${ORIGIN}/parts/CHEVROLET/IMPALA/C4001/2012`,
        })}</div>`,
      ),
      [`${ORIGIN}/parts/`]: caltonDoc(
        "/parts/",
        `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/CHEVROLET" class="aps-make-link"><span class="aps-make-link__label">CHEVROLET</span><span class="aps-make-link__count">1</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHEVROLET`]: caltonDoc(
        "/parts/CHEVROLET",
        `<div id="menumodellist"><a href="${ORIGIN}/parts/CHEVROLET/IMPALA" class="aps-model-link"><span class="aps-make-link__label">IMPALA</span><span class="aps-make-link__count">1</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHEVROLET/IMPALA`]: caltonDoc(
        "/parts/CHEVROLET/IMPALA",
        `<div id="iiscont"><div class="aps-la-grid">${caltonCard({
          stock: "C4001",
          vin: cleanVin,
          year: 2012,
          title: "CHEVROLET IMPALA",
          href: `${ORIGIN}/parts/CHEVROLET/IMPALA/C4001/2012`,
        })}</div></div>`,
      ),
    };

    const bareGridRes = await Effect.runPromise(
      replayRecordedRun({
        definition: withMinCount(1),
        recording: makeRecording(bareGridArrivals),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(bareGridRes.finalOutcome)).toBe(true);
    expect(bareGridRes.vehicles).toHaveLength(1);
    expect(bareGridRes.vehicles[0]?.vehicle.vin).toBe(cleanVin);

    // Model menu dropping 2% of make-menu badges (12,640 / 12,901 = 98.0% < 99% floor) holds Calton.
    const droppedModelMenuPages = {
      [`${ORIGIN}/`]: caltonDoc(
        "/",
        `<div class="aps-latest-arrivals"><p class="aps-la-no-results">No vehicles found.</p></div>`,
      ),
      [`${ORIGIN}/parts/`]: caltonDoc(
        "/parts/",
        `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/CHEVROLET" class="aps-make-link"><span class="aps-make-link__label">CHEVROLET</span><span class="aps-make-link__count">12901</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHEVROLET`]: caltonDoc(
        "/parts/CHEVROLET",
        `<div id="menumodellist"><a href="${ORIGIN}/parts/CHEVROLET/IMPALA" class="aps-model-link"><span class="aps-make-link__label">IMPALA</span><span class="aps-make-link__count">12640</span></a></div>`,
      ),
    };

    const droppedModelMenuRes = await Effect.runPromise(
      replayRecordedRun({
        definition: withMinCount(1),
        recording: makeRecording(droppedModelMenuPages),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(droppedModelMenuRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(droppedModelMenuRes.finalOutcome)) {
      const outcome = droppedModelMenuRes.finalOutcome.outcomes[0];

      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("claimed-total-mismatch");
      }
    }
  });

  test("publishes cleanly when a single 1-car model goes empty mid-crawl within the 99% badge coverage floor", async () => {
    const impalaCards = Array.from({ length: 99 }, (_, idx) => {
      const n = idx + 1;
      const stock = `C9${String(n).padStart(4, "0")}`;
      const vin = `1CALTEMPTY${String(n).padStart(7, "0")}`;

      return caltonCard({
        stock,
        vin,
        year: 2012,
        title: "CHEVROLET IMPALA",
        href: `${ORIGIN}/parts/CHEVROLET/IMPALA/${stock}/2012`,
      });
    }).join("");

    const oneEmptyModelPages = {
      [`${ORIGIN}/`]: caltonDoc(
        "/",
        `<div class="aps-latest-arrivals"><p class="aps-la-no-results">No vehicles found.</p></div>`,
      ),
      [`${ORIGIN}/parts/`]: caltonDoc(
        "/parts/",
        `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/CHEVROLET" class="aps-make-link"><span class="aps-make-link__label">CHEVROLET</span><span class="aps-make-link__count">100</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHEVROLET`]: caltonDoc(
        "/parts/CHEVROLET",
        `<div id="menumodellist"><a href="${ORIGIN}/parts/CHEVROLET/IMPALA" class="aps-model-link"><span class="aps-make-link__label">IMPALA</span><span class="aps-make-link__count">99</span></a><a href="${ORIGIN}/parts/CHEVROLET/CORVETTE" class="aps-model-link"><span class="aps-make-link__label">CORVETTE</span><span class="aps-make-link__count">1</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHEVROLET/IMPALA`]: caltonDoc(
        "/parts/CHEVROLET/IMPALA",
        `<div id="iiscont"><div class="aps-la-grid">${impalaCards}</div></div>`,
      ),
      [`${ORIGIN}/parts/CHEVROLET/CORVETTE`]: caltonDoc(
        "/parts/CHEVROLET/CORVETTE",
        `<div id="iiscont"><div class="aps-no-results__message"><p>No Results.. Try Browsing Our Parts Or Search Again</p></div></div>`,
      ),
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: withMinCount(1),
        recording: makeRecording(oneEmptyModelPages),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(99);
  });
});
