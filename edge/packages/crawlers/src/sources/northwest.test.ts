import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { EngineLimits } from "../engine/limits.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { NORTHWEST_SOURCE } from "./northwest.ts";

const ORIGIN = "https://northwestautoparts.com";

function nwDoc(body: string, urgid = "AK01", home = "northwestautoparts.com"): string {
  return `<!doctype html><html><head><script>var urgid='${urgid}'; var iisHomeUrl='${home}';</script></head><body><div>Northwest Auto Parts 5700 Camelot Drive Anchorage, AK 99504 907-333-6531</div>${body}</body></html>`;
}

function nwCard(params: {
  readonly stock: string;
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly title?: string;
  readonly href: string;
  readonly img?: string;
  readonly inquiry?: string;
}): string {
  const title = params.title ?? `${params.make} ${params.model}`;

  const inquiry =
    params.inquiry ?? `${params.year} ${params.make} ${params.model} - VIN ${params.vin}`;

  const img =
    params.img ??
    `https://da8h1v3w8q6n5.cloudfront.net/ak01/images/${params.stock}/${params.stock}_1.jpg`;

  return `<div class="card-price"><div class="card-img"><img data-src="${img}" /></div><div class="car-details"><b>Stock:</b> ${params.stock}<br/><b>Year:</b> ${params.year}<br/><b>Make/Model :</b> ${title}<br/><b>Vin :</b> ${params.vin}<br/></div><a href="${params.href}">See Parts</a><button data-vehicle="${inquiry}">Inquire</button></div>`;
}

function makeRecording(pages: Readonly<Record<string, string>>): RecordedRun {
  return {
    source: "northwest",
    day: "2026-12-29",
    runId: "northwest-test",
    pages: Object.entries(pages).map(([url, bodyText]) => ({
      envelope: {
        version: 1,
        source: "northwest",
        day: "2026-12-29",
        runId: "northwest-test",
        request: { method: "GET", url },
        response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
      },
      bodyText,
    })),
  };
}

function withMinCount(min: number) {
  return {
    ...NORTHWEST_SOURCE,
    yards:
      NORTHWEST_SOURCE.yards.kind === "static"
        ? {
            kind: "static" as const,
            yards: NORTHWEST_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: min })),
          }
        : NORTHWEST_SOURCE.yards,
  };
}

describe("northwest source", () => {
  test("declares AK01 metadata, dedicated URG proxy lane, 20s timeout, and 3.5s spacing", async () => {
    expect(NORTHWEST_SOURCE.source).toBe("northwest");
    expect(NORTHWEST_SOURCE.site.sharedOriginGroup).toBeUndefined();
    expect(NORTHWEST_SOURCE.site.transport).toBe("proxy");

    const started = NORTHWEST_SOURCE.start();

    expect(started.pages[0]?.url).toBe(`${ORIGIN}/search-inventory/`);
    expect(started.pages[0]?.extraHeaders?.Referer).toBe(`${ORIGIN}/search-inventory/`);

    const limits = await Effect.runPromise(
      EngineLimits.resolve(NORTHWEST_SOURCE.site.limits, NORTHWEST_SOURCE.site.sharedOriginGroup),
    );

    expect(limits.requestTimeoutMs).toBe(20_000);
    expect(limits.spacingMs).toBe(3_500);
    expect(limits.maxRetries).toBe(2);
  });

  test("binds repeated-make-stripped heading (SAFARI (GMC)), rejects placeholder photos, and resumes across chunks", async () => {
    const vin = "1GKDM19W7YB512345";

    const pages = {
      [`${ORIGIN}/search-inventory/`]: nwDoc(`<a href="${ORIGIN}/parts/makes/">Browse Makes</a>`),
      [`${ORIGIN}/parts/makes/`]: nwDoc(
        `<a href="//northwestautoparts.com/parts/GMC" class="iis-center-block">GMC <span class="badge">1</span></a>`,
      ),
      [`${ORIGIN}/parts/GMC`]: nwDoc(
        `<a href="//northwestautoparts.com/parts/GMC/SAFARI_(GMC)/" class="iis-center-block">SAFARI (GMC) <span class="badge">1</span></a>`,
      ),
      [`${ORIGIN}/parts/GMC/SAFARI_(GMC)/`]: nwDoc(
        `<h1>Used GMC SAFARI Parts</h1><div class="card-deck">${nwCard({
          stock: "K574",
          vin,
          year: 2000,
          make: "GMC",
          model: "SAFARI (GMC)",
          href: "//northwestautoparts.com/parts/GMC/SAFARI_(GMC)/K574/2000",
          img: "https://da8h1v3w8q6n5.cloudfront.net/ak01/images/K574/placeholder.jpg",
        })}</div>`,
      ),
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: {
          ...withMinCount(1),
          site: {
            ...NORTHWEST_SOURCE.site,
            limits: {
              ...NORTHWEST_SOURCE.site.limits,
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
    expect(res.vehicles[0]?.vehicle.model).toBe("SAFARI (GMC)");
    expect(res.vehicles[0]?.vehicle.imageUrl).toBeNull();
  });

  test("enforces 99% badge coverage floor and quarantines cross-model VIN conflicts", async () => {
    const sharedVin = "1HGCM82633A004352";
    const cleanVin = "2C4RC1CG6CR124992";

    // Missing > 1% of advertised badges fails closed.
    const shortPages = {
      [`${ORIGIN}/search-inventory/`]: nwDoc(`<a href="${ORIGIN}/parts/makes/">Browse Makes</a>`),
      [`${ORIGIN}/parts/makes/`]: nwDoc(
        `<a href="//northwestautoparts.com/parts/HONDA" class="iis-center-block">HONDA <span class="badge">10</span></a>`,
      ),
      [`${ORIGIN}/parts/HONDA`]: nwDoc(
        `<a href="//northwestautoparts.com/parts/HONDA/ACCORD/" class="iis-center-block">ACCORD <span class="badge">10</span></a>`,
      ),
      [`${ORIGIN}/parts/HONDA/ACCORD/`]: nwDoc(
        `<h1>Used HONDA ACCORD Parts</h1><div class="card-deck">${nwCard({
          stock: "A1",
          vin: cleanVin,
          year: 2012,
          make: "HONDA",
          model: "ACCORD",
          href: "//northwestautoparts.com/parts/HONDA/ACCORD/A1/2012",
        })}</div>`,
      ),
    };

    const shortRes = await Effect.runPromise(
      replayRecordedRun({
        definition: withMinCount(1),
        recording: makeRecording(shortPages),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(shortRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(shortRes.finalOutcome)) {
      const outcome = shortRes.finalOutcome.outcomes[0];

      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("claimed-total-mismatch");
      }
    }

    // Cross-model conflicting VIN is quarantined while clean VINs survive.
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
        nwCard({
          stock: `A${10 + idx}`,
          vin,
          year: 2012,
          make: "HONDA",
          model: "ACCORD",
          href: `//northwestautoparts.com/parts/HONDA/ACCORD/A${10 + idx}/2012`,
        }),
      )
      .join("");

    const conflictPages = {
      [`${ORIGIN}/search-inventory/`]: nwDoc(`<a href="${ORIGIN}/parts/makes/">Browse Makes</a>`),
      [`${ORIGIN}/parts/makes/`]: nwDoc(
        `<a href="//northwestautoparts.com/parts/HONDA" class="iis-center-block">HONDA <span class="badge">9</span></a>`,
      ),
      [`${ORIGIN}/parts/HONDA`]: nwDoc(
        `<a href="//northwestautoparts.com/parts/HONDA/ACCORD/" class="iis-center-block">ACCORD <span class="badge">8</span></a><a href="//northwestautoparts.com/parts/HONDA/CIVIC/" class="iis-center-block">CIVIC <span class="badge">1</span></a>`,
      ),
      [`${ORIGIN}/parts/HONDA/ACCORD/`]: nwDoc(
        `<h1>Used HONDA ACCORD Parts</h1><div class="card-deck">${nwCard({
          stock: "A1",
          vin: sharedVin,
          year: 2003,
          make: "HONDA",
          model: "ACCORD",
          href: "//northwestautoparts.com/parts/HONDA/ACCORD/A1/2003",
        })}${accordCleanCards}</div>`,
      ),
      [`${ORIGIN}/parts/HONDA/CIVIC/`]: nwDoc(
        `<h1>Used HONDA CIVIC Parts</h1><div class="card-deck">${nwCard({
          stock: "C1",
          vin: sharedVin,
          year: 2004,
          make: "HONDA",
          model: "CIVIC",
          href: "//northwestautoparts.com/parts/HONDA/CIVIC/C1/2004",
        })}</div>`,
      ),
    };

    const conflictRes = await Effect.runPromise(
      replayRecordedRun({
        definition: {
          ...withMinCount(1),
          site: {
            ...NORTHWEST_SOURCE.site,
            limits: {
              ...NORTHWEST_SOURCE.site.limits,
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

  test("holds yard when model menus drop 279 of 7000 make-menu badges (below 99% floor)", async () => {
    // 6,721 / 7,000 = 96.0% (above the 95% default floor, below Northwest's 99% model-menu floor).
    const droppedModelsPages = {
      [`${ORIGIN}/search-inventory/`]: nwDoc(`<a href="${ORIGIN}/parts/makes/">Browse Makes</a>`),
      [`${ORIGIN}/parts/makes/`]: nwDoc(
        `<a href="//northwestautoparts.com/parts/FORD" class="iis-center-block">FORD <span class="badge">7000</span></a>`,
      ),
      [`${ORIGIN}/parts/FORD`]: nwDoc(
        `<a href="//northwestautoparts.com/parts/FORD/F150/" class="iis-center-block">F150 <span class="badge">6721</span></a>`,
      ),
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: withMinCount(1),
        recording: makeRecording(droppedModelsPages),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];

      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("claimed-total-mismatch");
      }
    }
  });
});
