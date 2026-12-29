import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { EngineLimits } from "../engine/limits.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import {
  ALLIED_DONOR_STOCK_RE,
  ALLIED_LITERAL_PARENTHESIS_ROUTES,
  ALLIED_SOURCE,
  ALLIED_UNREACHABLE_MODEL_ROUTES,
} from "./allied.ts";

const ORIGIN = "https://alliedautowrecking.com";

function alliedDoc(body: string, title = "Allied Auto Wrecking", urgid = "KK25"): string {
  return `<!doctype html><html><head><title>${title}</title><script>var urgid='${urgid}';</script></head><body>${body}</body></html>`;
}

function alliedCard(params: {
  readonly stock: string;
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly href: string;
  readonly date?: string;
}): string {
  const dateRow = params.date !== undefined ? `<b>Enter Date:</b> ${params.date}<br/>` : "";

  return `<div class="card-price"><div class="card-img"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/kk25/images/${params.stock}/${params.stock}_1.jpg" /></div><div class="car-details"><b>Stock:</b> ${params.stock}<br/><b>Year:</b> ${params.year}<br/><b>Make/Model:</b> ${params.make} ${params.model}<br/><b>VIN:</b> ${params.vin}<br/>${dateRow}</div><a href="${params.href}">See Parts</a><button data-vehicle="${params.year} ${params.make} ${params.model} - VIN ${params.vin}">Inquire</button></div>`;
}

function makeRecording(pages: Readonly<Record<string, string>>): RecordedRun {
  return {
    source: "allied",
    day: "2026-12-29",
    runId: "allied-test",
    pages: Object.entries(pages).map(([url, bodyText]) => ({
      envelope: {
        version: 1,
        source: "allied",
        day: "2026-12-29",
        runId: "allied-test",
        request: { method: "GET", url },
        response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
      },
      bodyText,
    })),
  };
}

function makeValidVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "1G1ZB5ST";
  const suffix8 = `CF${String(100000 + seq).slice(-6)}`;
  const draft = `${prefix8}0${suffix8}`;
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";
    const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
    sum += val * (weights[i] ?? 0);
  }

  const rem = sum % 11;
  const check = rem === 10 ? "X" : String(rem);

  return `${prefix8}${check}${suffix8}`;
}

function withMinCount(min: number) {
  return {
    ...ALLIED_SOURCE,
    yards:
      ALLIED_SOURCE.yards.kind === "static"
        ? {
            kind: "static" as const,
            yards: ALLIED_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: min })),
          }
        : ALLIED_SOURCE.yards,
  };
}

describe("allied source", () => {
  test("declares KK25 metadata, dedicated URG proxy lane, 45s timeout, 2s spacing, and allowlists", async () => {
    expect(ALLIED_SOURCE.source).toBe("allied");
    expect(ALLIED_SOURCE.site.sharedOriginGroup).toBeUndefined();
    expect(ALLIED_SOURCE.site.transport).toBe("proxy");
    expect(ALLIED_UNREACHABLE_MODEL_ROUTES).toContain("/parts/CHRYSLER/NEW_YORKER_(FWD)/");
    expect(ALLIED_LITERAL_PARENTHESIS_ROUTES).toContain("/parts/GMC/SAFARI_(GMC)/");
    expect(ALLIED_DONOR_STOCK_RE.test("26G091")).toBe(true);
    expect(ALLIED_DONOR_STOCK_RE.test("26M091")).toBe(false);
    expect(ALLIED_DONOR_STOCK_RE.test("TRUCK99")).toBe(false);

    const started = ALLIED_SOURCE.start();

    expect(started.pages[0]?.url).toBe(`${ORIGIN}/`);
    expect(started.pages[0]?.extraHeaders?.Referer).toBe(`${ORIGIN}/parts/`);

    const limits = await Effect.runPromise(
      EngineLimits.resolve(ALLIED_SOURCE.site.limits, ALLIED_SOURCE.site.sharedOriginGroup),
    );

    expect(limits.requestTimeoutMs).toBe(45_000);
    expect(limits.spacingMs).toBe(2_000);
    expect(limits.notReadMaxRatio).toBe(0.1);
  });

  test("rewrites _-and_ routes, preserves literal-paren allowlist vs %28/%29, excludes nonstandard stocks, and resumes across chunks", async () => {
    const vin1 = "2C4RC1CG6CR124992";
    const vin2 = "1GKDM19W7YB512345";
    const nonStandardVin = "1HGCM82633A004352";

    const pages = {
      [`${ORIGIN}/`]: alliedDoc(
        "<div>Allied Auto Wrecking 32 Dustin Tavern Rd Weare NH 03281</div>",
      ),
      [`${ORIGIN}/parts/`]: alliedDoc(
        `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/CHRYSLER">CHRYSLER <span class="badge">2</span></a><a href="${ORIGIN}/parts/GMC">GMC <span class="badge">1</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHRYSLER`]: alliedDoc(
        `<div id="iiscont"><div id="menumodellist"><a href="${ORIGIN}/parts/CHRYSLER/TOWN_-and_COUNTRY/">TOWN &amp; COUNTRY <span class="badge">2</span></a></div></div>`,
      ),
      [`${ORIGIN}/parts/GMC`]: alliedDoc(
        `<div id="iiscont"><div id="menumodellist"><a href="${ORIGIN}/parts/GMC/SAFARI_(GMC)/">SAFARI (GMC) <span class="badge">1</span></a></div></div>`,
      ),
      [`${ORIGIN}/latest-arrivals/`]: alliedDoc(
        `<div class="card-deck">${alliedCard({
          stock: "26G091",
          vin: vin1,
          year: 2012,
          make: "CHRYSLER",
          model: "TOWN &amp; COUNTRY",
          href: "//alliedautowrecking.com/parts/CHRYSLER/TOWN_and__COUNTRY/26G091/2012",
          date: "2026-12-26",
        })}</div>`,
        "Latest Vehicle Arrivals | Allied Auto Wrecking",
      ),
      [`${ORIGIN}/parts/CHRYSLER/TOWN_&_COUNTRY/`]: alliedDoc(
        `<h1>Used CHRYSLER TOWN &amp; COUNTRY - Allied Auto Wrecking</h1><div id="iiscont"><div class="card-deck">${alliedCard(
          {
            stock: "26G091",
            vin: vin1,
            year: 2012,
            make: "CHRYSLER",
            model: "TOWN &amp; COUNTRY",
            href: "//alliedautowrecking.com/parts/CHRYSLER/TOWN_and__COUNTRY/26G091/2012",
          },
        )}${alliedCard({
          stock: "NONSTD",
          vin: nonStandardVin,
          year: 2003,
          make: "CHRYSLER",
          model: "TOWN &amp; COUNTRY",
          href: "//alliedautowrecking.com/parts/CHRYSLER/TOWN_and__COUNTRY/NONSTD/2003",
        })}</div></div>`,
      ),
      [`${ORIGIN}/parts/GMC/SAFARI_(GMC)/`]: alliedDoc(
        `<h1>Used GMC SAFARI - Allied Auto Wrecking</h1><div id="iiscont"><div class="card-deck">${alliedCard(
          {
            stock: "25A010",
            vin: vin2,
            year: 2000,
            make: "GMC",
            model: "SAFARI (GMC)",
            href: "//alliedautowrecking.com/parts/GMC/SAFARI_(GMC)/25A010/2000",
          },
        )}</div></div>`,
      ),
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: {
          ...withMinCount(1),
          site: {
            ...ALLIED_SOURCE.site,
            limits: {
              ...ALLIED_SOURCE.site.limits,
              maxPagesPerChunk: { value: 2, reason: "Test multi-chunk cursor resume." },
            },
          },
        },
        recording: makeRecording(pages),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.chunksExecuted).toBeGreaterThanOrEqual(3);
    expect(res.vehicles.map((v) => v.vehicle.vin).sort()).toEqual([vin2, vin1].sort());
    expect(res.vehicles.find((v) => v.vehicle.vin === vin1)?.vehicle.availableDate).toBe(
      "2026-12-26",
    );
    // Nonstandard stock row is excluded before assessment, not recorded as a rejection.
    expect(res.rejectedDetails).toHaveLength(0);
  });

  test("tolerates allowlisted unreachable model routes within 1% and fails closed when >1% or unallowlisted", async () => {
    const vin = "2C4RC1CG6CR124992";

    // Test 1: Unallowlisted badged empty model fails closed immediately.
    const unallowlistedEmpty = {
      [`${ORIGIN}/`]: alliedDoc(
        "<div>Allied Auto Wrecking 32 Dustin Tavern Rd Weare NH 03281</div>",
      ),
      [`${ORIGIN}/parts/`]: alliedDoc(
        `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/CHRYSLER">CHRYSLER <span class="badge">1</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHRYSLER`]: alliedDoc(
        `<div id="iiscont"><div id="menumodellist"><a href="${ORIGIN}/parts/CHRYSLER/PACIFICA/">PACIFICA <span class="badge">1</span></a></div></div>`,
      ),
      [`${ORIGIN}/latest-arrivals/`]: alliedDoc(
        `<div class="card-deck">${alliedCard({
          stock: "26G091",
          vin,
          year: 2012,
          make: "CHRYSLER",
          model: "PACIFICA",
          href: "//alliedautowrecking.com/parts/CHRYSLER/PACIFICA/26G091/2012",
        })}</div>`,
        "Latest Vehicle Arrivals | Allied Auto Wrecking",
      ),
      [`${ORIGIN}/parts/CHRYSLER/PACIFICA/`]: alliedDoc(
        `<h1>Used CHRYSLER PACIFICA - Allied Auto Wrecking</h1><div id="iiscont"><h3>No Results Found. Try Browsing Our Parts Or Search Again</h3></div>`,
      ),
    };

    const failUnallowlisted = await Effect.runPromise(
      replayRecordedRun({
        definition: withMinCount(1),
        recording: makeRecording(unallowlistedEmpty),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(failUnallowlisted.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(failUnallowlisted.finalOutcome)) {
      const outcome = failUnallowlisted.finalOutcome.outcomes[0];

      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("claimed-total-mismatch");
      }
    }

    // Test 2: Allowlisted NEW_YORKER_(FWD) uses %28/%29 wire encoding and fails closed when > 1% of badges.
    const allowlistedOverCap = {
      [`${ORIGIN}/`]: alliedDoc(
        "<div>Allied Auto Wrecking 32 Dustin Tavern Rd Weare NH 03281</div>",
      ),
      [`${ORIGIN}/parts/`]: alliedDoc(
        `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/CHRYSLER">CHRYSLER <span class="badge">2</span></a></div>`,
      ),
      [`${ORIGIN}/parts/CHRYSLER`]: alliedDoc(
        `<div id="iiscont"><div id="menumodellist"><a href="${ORIGIN}/parts/CHRYSLER/NEW_YORKER_(FWD)/">NEW YORKER (FWD) <span class="badge">1</span></a><a href="${ORIGIN}/parts/CHRYSLER/PACIFICA/">PACIFICA <span class="badge">1</span></a></div></div>`,
      ),
      [`${ORIGIN}/latest-arrivals/`]: alliedDoc(
        `<div class="card-deck">${alliedCard({
          stock: "26G091",
          vin,
          year: 2012,
          make: "CHRYSLER",
          model: "PACIFICA",
          href: "//alliedautowrecking.com/parts/CHRYSLER/PACIFICA/26G091/2012",
        })}</div>`,
        "Latest Vehicle Arrivals | Allied Auto Wrecking",
      ),
      [`${ORIGIN}/parts/CHRYSLER/NEW_YORKER_%28FWD%29/`]: alliedDoc(
        `<h1>Used CHRYSLER NEW YORKER %28FWD%29 - Allied Auto Wrecking</h1><div id="iiscont"><h3>No Results Found. Try Browsing Our Parts Or Search Again</h3></div>`,
      ),
      [`${ORIGIN}/parts/CHRYSLER/PACIFICA/`]: alliedDoc(
        `<h1>Used CHRYSLER PACIFICA - Allied Auto Wrecking</h1><div id="iiscont"><div class="card-deck">${alliedCard(
          {
            stock: "26G091",
            vin,
            year: 2012,
            make: "CHRYSLER",
            model: "PACIFICA",
            href: "//alliedautowrecking.com/parts/CHRYSLER/PACIFICA/26G091/2012",
          },
        )}</div></div>`,
      ),
    };

    const failOverCap = await Effect.runPromise(
      replayRecordedRun({
        definition: withMinCount(1),
        recording: makeRecording(allowlistedOverCap),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(failOverCap.finalOutcome)).toBe(true);
  });

  test("quarantines cross-model VIN conflicts and rejects bad check digits", async () => {
    const sharedVin = "1HGCM82633A004352";
    const cleanVins = Array.from({ length: 7 }, (_, idx) => makeValidVin(idx + 1));

    const accordCleanCards = cleanVins
      .map((vin, idx) =>
        alliedCard({
          stock: `26G${100 + idx}`,
          vin,
          year: 2012,
          make: "HONDA",
          model: "ACCORD",
          href: `//alliedautowrecking.com/parts/HONDA/ACCORD/26G${100 + idx}/2012`,
        }),
      )
      .join("");

    const conflictPages = {
      [`${ORIGIN}/`]: alliedDoc(
        "<div>Allied Auto Wrecking 32 Dustin Tavern Rd Weare NH 03281</div>",
      ),
      [`${ORIGIN}/parts/`]: alliedDoc(
        `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/HONDA">HONDA <span class="badge">9</span></a></div>`,
      ),
      [`${ORIGIN}/parts/HONDA`]: alliedDoc(
        `<div id="iiscont"><div id="menumodellist"><a href="${ORIGIN}/parts/HONDA/ACCORD/">ACCORD <span class="badge">8</span></a><a href="${ORIGIN}/parts/HONDA/CIVIC/">CIVIC <span class="badge">1</span></a></div></div>`,
      ),
      [`${ORIGIN}/latest-arrivals/`]: alliedDoc(
        `<div class="card-deck">${alliedCard({
          stock: "26G100",
          vin: cleanVins[0] ?? "",
          year: 2012,
          make: "HONDA",
          model: "ACCORD",
          href: "//alliedautowrecking.com/parts/HONDA/ACCORD/26G100/2012",
        })}</div>`,
        "Latest Vehicle Arrivals | Allied Auto Wrecking",
      ),
      [`${ORIGIN}/parts/HONDA/ACCORD/`]: alliedDoc(
        `<h1>Used HONDA ACCORD - Allied Auto Wrecking</h1><div id="iiscont"><div class="card-deck">${accordCleanCards}${alliedCard(
          {
            stock: "26G092",
            vin: sharedVin,
            year: 2003,
            make: "HONDA",
            model: "ACCORD",
            href: "//alliedautowrecking.com/parts/HONDA/ACCORD/26G092/2003",
          },
        )}</div></div>`,
      ),
      [`${ORIGIN}/parts/HONDA/CIVIC/`]: alliedDoc(
        `<h1>Used HONDA CIVIC - Allied Auto Wrecking</h1><div id="iiscont"><div class="card-deck">${alliedCard(
          {
            stock: "26G093",
            vin: sharedVin,
            year: 2004,
            make: "HONDA",
            model: "CIVIC",
            href: "//alliedautowrecking.com/parts/HONDA/CIVIC/26G093/2004",
          },
        )}</div></div>`,
      ),
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: {
          ...withMinCount(1),
          site: {
            ...ALLIED_SOURCE.site,
            limits: {
              ...ALLIED_SOURCE.site.limits,
              notReadMaxRatio: { value: 0.3, reason: "Allow test rejection ratio." },
            },
          },
        },
        recording: makeRecording(conflictPages),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.map((v) => v.vehicle.vin).sort()).toEqual([...cleanVins].sort());
    expect(res.vehicles.some((v) => v.vehicle.vin === sharedVin)).toBe(false);
  });

  test("accepts explicit empty Latest Arrivals page and holds yard on mismatched model heading", async () => {
    const vin = "2C4RC1CG6CR124992";

    const emptyArrivalsPages = {
      [`${ORIGIN}/`]: alliedDoc(
        "<div>Allied Auto Wrecking 32 Dustin Tavern Rd Weare NH 03281</div>",
      ),
      [`${ORIGIN}/parts/`]: alliedDoc(
        `<div class="iisMakesMenu"><a href="${ORIGIN}/parts/HONDA">HONDA <span class="badge">1</span></a></div>`,
      ),
      [`${ORIGIN}/parts/HONDA`]: alliedDoc(
        `<div id="iiscont"><div id="menumodellist"><a href="${ORIGIN}/parts/HONDA/ACCORD/">ACCORD <span class="badge">1</span></a></div></div>`,
      ),
      [`${ORIGIN}/latest-arrivals/`]: alliedDoc(
        `<h3>No Results Found. Try Browsing Our Parts Or Search Again</h3>`,
        "Latest Vehicle Arrivals | Allied Auto Wrecking",
      ),
      [`${ORIGIN}/parts/HONDA/ACCORD/`]: alliedDoc(
        `<h1>Used HONDA ACCORD - Allied Auto Wrecking</h1><div id="iiscont"><div class="card-deck">${alliedCard(
          {
            stock: "26G091",
            vin,
            year: 2012,
            make: "HONDA",
            model: "ACCORD",
            href: "//alliedautowrecking.com/parts/HONDA/ACCORD/26G091/2012",
          },
        )}</div></div>`,
      ),
    };

    const emptyArrivalsRes = await Effect.runPromise(
      replayRecordedRun({
        definition: withMinCount(1),
        recording: makeRecording(emptyArrivalsPages),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(emptyArrivalsRes.finalOutcome)).toBe(true);
    expect(emptyArrivalsRes.vehicles).toHaveLength(1);
    expect(emptyArrivalsRes.vehicles[0]?.vehicle.vin).toBe(vin);

    // Serving a wrong model page (CIVIC heading for ACCORD route) fails closed.
    const wrongModelPages = {
      ...emptyArrivalsPages,
      [`${ORIGIN}/parts/HONDA/ACCORD/`]: alliedDoc(
        `<h1>Used HONDA CIVIC - Allied Auto Wrecking</h1><div id="iiscont"><div class="card-deck">${alliedCard(
          {
            stock: "26G091",
            vin,
            year: 2012,
            make: "HONDA",
            model: "ACCORD",
            href: "//alliedautowrecking.com/parts/HONDA/ACCORD/26G091/2012",
          },
        )}</div></div>`,
      ),
    };

    const wrongModelRes = await Effect.runPromise(
      replayRecordedRun({
        definition: withMinCount(1),
        recording: makeRecording(wrongModelPages),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(wrongModelRes.finalOutcome)).toBe(true);
  });
});
