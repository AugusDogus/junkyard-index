import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { EngineLimits } from "../engine/limits.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import { createHttpTransportAdapter, type FetchLike } from "../engine/transport.ts";
import { createInMemoryPartStore, replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { CHAZ_SOURCE } from "./chaz.ts";

const ORIGIN = "https://www.chazsauto.com";
const EXPECTED_DEFER_BACKOFF_MS = [300_000, 600_000, 1_200_000, 600_000] as const;

function makeValidVin(index: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "1HGCM826";
  const suffix8 = `3A${String(100000 + index).slice(-6)}`;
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

function chazDoc(body: string, title = "Chaz", urgid = "MD08"): string {
  return `<!doctype html><html><head><title>${title}</title><script>var urgid='${urgid}';</script></head><body><a href="tel:410-876-7815">410-876-7815</a><div>Chaz's Used Auto Parts 6035 Taneytown Pike</div>${body}</body></html>`;
}

function chazModelCard(make: string, model: string, stock: string, vin: string): string {
  return `<div class="card-price"><div class="card-img"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/md08/images/${stock}/${stock}_1.jpg" /></div><div class="car-details"><b>Stock:</b> ${stock}<br/><b>Year:</b> 2003<br/><b>Make/Model:</b> ${make} ${model}<br/><b>VIN:</b> ${vin}<br/></div><a href="/parts/${make}/${model}/${stock}/2003">See Parts</a><button data-vehicle="2003 ${make} ${model} - VIN ${vin}">Inquire</button></div>`;
}

function buildFiveModelPages() {
  const models = ["ACCORD", "CIVIC", "CRV", "ODYSSEY", "PILOT"] as const;
  const vins = models.map((_, idx) => makeValidVin(idx + 1));

  const pages = new Map<string, string>([
    [
      `${ORIGIN}/contact/`,
      chazDoc(
        `<div>Taneytown, MD 21787</div><iframe src="https://www.google.com/maps/embed?pb=Chaz%27s%20Used%20Auto%20Parts%20%26%20Towing%20Inc"></iframe>`,
      ),
    ],
    [
      `${ORIGIN}/parts/makes/`,
      chazDoc(
        `<div id="iiscont"><div class="iisMakesMenu"><a class="iis-center-block" href="/parts/HONDA">HONDA <span class="badge">${models.length}</span></a></div></div>`,
      ),
    ],
    [
      `${ORIGIN}/parts/HONDA`,
      chazDoc(
        `<div id="iiscont">${models
          .map(
            (model) =>
              `<a class="iis-center-block" href="/parts/HONDA/${model}/">${model} <span class="badge">1</span></a>`,
          )
          .join("")}</div>`,
      ),
    ],
    [
      `${ORIGIN}/recent-arrivals/`,
      chazDoc(
        `<div class="card-deck">${chazModelCard("HONDA", models[0], "C10", vins[0] ?? "")}</div>`,
        "Recent Arrivals - Chaz's Used Auto Parts & Towing",
      ),
    ],
  ]);

  for (let i = 0; i < models.length; i += 1) {
    const model = models[i];
    const vin = vins[i];

    if (model === undefined || vin === undefined) continue;
    const stock = `C${10 + i}`;

    pages.set(
      `${ORIGIN}/parts/HONDA/${model}/`,
      chazDoc(
        `<div id="iiscont"><p>Some vehicles may not show parts available if we haven't parted them out yet.</p><div class="card-deck">${chazModelCard("HONDA", model, stock, vin)}</div></div>`,
      ),
    );
  }

  return { models, vins, pages };
}

describe("chaz source", () => {
  test("declares MD08 metadata, solo origin, proxy transport, and 3.5s spacing", async () => {
    expect(CHAZ_SOURCE.source).toBe("chaz");
    expect(CHAZ_SOURCE.site.sharedOriginGroup).toBeUndefined();
    expect(CHAZ_SOURCE.site.transport).toBe("proxy");

    const limits = await Effect.runPromise(
      EngineLimits.resolve(CHAZ_SOURCE.site.limits, CHAZ_SOURCE.site.sharedOriginGroup),
    );

    expect(limits.spacingMs).toBe(3_500);
  });

  test("unions recent-arrivals with Enter Date, verifies data-vehicle inquiry, and handles &-to--and empty heading", async () => {
    const vin = "1HGCM82633A004352";

    const pages = {
      [`${ORIGIN}/contact/`]: chazDoc(
        `<div>Taneytown, MD 21787</div><iframe src="https://www.google.com/maps/embed?pb=Chaz%27s%20Used%20Auto%20Parts%20%26%20Towing%20Inc"></iframe>`,
      ),
      [`${ORIGIN}/parts/makes/`]: chazDoc(
        `<div id="iiscont"><div class="iisMakesMenu"><a class="iis-center-block" href="/parts/CHRYSLER">CHRYSLER <span class="badge">0</span></a></div></div>`,
      ),
      [`${ORIGIN}/parts/CHRYSLER`]: chazDoc(
        `<div id="iiscont"><a class="iis-center-block" href="/parts/CHRYSLER/TOWN_-and_COUNTRY/">TOWN &amp; COUNTRY <span class="badge">0</span></a></div>`,
      ),
      [`${ORIGIN}/recent-arrivals/`]: chazDoc(
        `<div class="card-deck"><div class="card-price"><div class="card-img"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/md08/images/C10/C10_1.jpg" /></div><div class="car-details"><b>Stock:</b> C10<br/><b>Year:</b> 2015<br/><b>Make/Model:</b> CHRYSLER TOWN &amp; COUNTRY<br/><b>VIN:</b> ${vin}<br/><b>Enter Date:</b> 2026-12-27<br/></div><a href="/parts/CHRYSLER/TOWN_and__COUNTRY/C10/2015">See Parts</a><button data-vehicle="2015 CHRYSLER TOWN &amp; COUNTRY - VIN ${vin}">Inquire</button></div></div>`,
        "Recent Arrivals - Chaz's Used Auto Parts & Towing",
      ),
      [`${ORIGIN}/parts/CHRYSLER/TOWN_-and_COUNTRY/`]: chazDoc(
        `<h2>Used CHRYSLER TOWN -and COUNTRY</h2><div id="iiscont"><h3>No Results Found. Try Browsing Our Parts Or Search Again</h3></div>`,
      ),
    };

    const recording: RecordedRun = {
      source: "chaz",
      day: "2026-12-28",
      runId: "chaz-test",
      pages: Object.entries(pages).map(([url, bodyText]) => ({
        envelope: {
          version: 1,
          source: "chaz",
          day: "2026-12-28",
          runId: "chaz-test",
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    };

    const testDef = {
      ...CHAZ_SOURCE,
      yards:
        CHAZ_SOURCE.yards.kind === "static"
          ? {
              kind: "static" as const,
              yards: CHAZ_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
            }
          : CHAZ_SOURCE.yards,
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
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-27");
    expect(res.vehicles[0]?.vehicle.model).toBe("TOWN & COUNTRY");
  });

  test("survives a 5-minute HTTP 503 outage via progressive 5m/10m/20m/10m (45m total) deferrals", async () => {
    const vin = "1HGCM82633A004352";

    const pages = new Map<string, string>([
      [
        `${ORIGIN}/contact/`,
        chazDoc(
          `<div>Taneytown, MD 21787</div><iframe src="https://www.google.com/maps/embed?pb=Chaz%27s%20Used%20Auto%20Parts%20%26%20Towing%20Inc"></iframe>`,
        ),
      ],
      [
        `${ORIGIN}/parts/makes/`,
        chazDoc(
          `<div id="iiscont"><div class="iisMakesMenu"><a class="iis-center-block" href="/parts/HONDA">HONDA <span class="badge">1</span></a></div></div>`,
        ),
      ],
      [
        `${ORIGIN}/parts/HONDA`,
        chazDoc(
          `<div id="iiscont"><a class="iis-center-block" href="/parts/HONDA/ACCORD/">ACCORD <span class="badge">1</span></a></div>`,
        ),
      ],
      [
        `${ORIGIN}/recent-arrivals/`,
        chazDoc(
          `<div class="card-deck"><div class="card-price"><div class="card-img"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/md08/images/C10/C10_1.jpg" /></div><div class="car-details"><b>Stock:</b> C10<br/><b>Year:</b> 2003<br/><b>Make/Model:</b> HONDA ACCORD<br/><b>VIN:</b> ${vin}<br/><b>Enter Date:</b> 2026-12-27<br/></div><a href="/parts/HONDA/ACCORD/C10/2003">See Parts</a><button data-vehicle="2003 HONDA ACCORD - VIN ${vin}">Inquire</button></div></div>`,
          "Recent Arrivals - Chaz's Used Auto Parts & Towing",
        ),
      ],
      [
        `${ORIGIN}/parts/HONDA/ACCORD/`,
        chazDoc(
          `<div id="iiscont"><p>Some vehicles may not show parts available if we haven't parted them out yet.</p><div class="card-deck"><div class="card-price"><div class="card-img"><img data-src="https://da8h1v3w8q6n5.cloudfront.net/md08/images/C10/C10_1.jpg" /></div><div class="car-details"><b>Stock:</b> C10<br/><b>Year:</b> 2003<br/><b>Make/Model:</b> HONDA ACCORD<br/><b>VIN:</b> ${vin}<br/></div><a href="/parts/HONDA/ACCORD/C10/2003">See Parts</a><button data-vehicle="2003 HONDA ACCORD - VIN ${vin}">Inquire</button></div></div></div>`,
        ),
      ],
    ]);

    const t0 = 1_700_000_000_000;
    let nowMs = t0;
    const outageEndMs = t0 + 5 * 60_000;

    const outageFetch: FetchLike = async (input) => {
      const url = String(input);

      if (url === `${ORIGIN}/parts/HONDA/ACCORD/` && nowMs < outageEndMs) {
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

    const testDef = {
      ...CHAZ_SOURCE,
      yards:
        CHAZ_SOURCE.yards.kind === "static"
          ? {
              kind: "static" as const,
              yards: CHAZ_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
            }
          : CHAZ_SOURCE.yards,
    };

    const store = createInMemoryPartStore();

    const transports = {
      adapters: new Map([["proxy" as const, createHttpTransportAdapter(outageFetch)]]),
    };

    let cursor = null;
    const deferDelays: number[] = [];
    let finalOutcome: ChunkRunOutcome | null = null;

    for (let i = 0; i < 10; i += 1) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: testDef,
          day: "2026-12-28",
          runId: "chaz-5min-503",
          cursor,
          partStore: store,
          transports,
          now: () => nowMs,
          sleep: () => Effect.void,
        }),
      );

      finalOutcome = out;

      if (ChunkRunOutcome.$is("Defer")(out)) {
        deferDelays.push(out.deferMs);
        cursor = out.cursor;
        nowMs += out.deferMs;
      } else if (ChunkRunOutcome.$is("Continue")(out)) {
        cursor = out.cursor;
      } else {
        break;
      }
    }

    expect(deferDelays).toEqual([300_000]);
    expect(nowMs).toBeGreaterThanOrEqual(outageEndMs);
    expect(finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);
  });

  test("defers and resumes mid-crawl 403, 500 and 522 at 80% without discarding earlier pages and applies 5m/10m/20m/10m (45m total) progressive backoff", async () => {
    // The last case is a shared URG lane, which never resends in place.
    for (const [status, sharedOriginGroup] of [
      [403, undefined],
      [500, undefined],
      [522, undefined],
      [522, "urg:aws"],
    ] as const) {
      const { pages } = buildFiveModelPages();
      const targetUrl = `${ORIGIN}/parts/HONDA/PILOT/`;
      const requestCounts = new Map<string, number>();
      let targetFailures = 0;
      // Off shared lanes, 5xx is retried twice in place before each deferral.
      const sendsPerDeferral = status === 403 || sharedOriginGroup !== undefined ? 1 : 3;

      const midCrawlOutageFetch: FetchLike = async (input) => {
        const url = String(input);
        requestCounts.set(url, (requestCounts.get(url) ?? 0) + 1);

        // Fail the 5th of 5 models (80% complete) 4 times to exercise the full 5m/10m/20m/10m (45m total) ladder,
        // then recover on the 5th attempt.
        if (
          url === targetUrl &&
          targetFailures < EXPECTED_DEFER_BACKOFF_MS.length * sendsPerDeferral
        ) {
          targetFailures += 1;

          return new Response(status === 403 ? "Forbidden" : "Internal Server Error", {
            status,
            headers: { "content-type": "text/html" },
          });
        }

        const body = pages.get(url);

        return body !== undefined
          ? new Response(body, { status: 200, headers: { "content-type": "text/html" } })
          : new Response("Not Found", { status: 404, headers: { "content-type": "text/html" } });
      };

      const testDef = {
        ...CHAZ_SOURCE,
        site: { ...CHAZ_SOURCE.site, sharedOriginGroup },
        yards:
          CHAZ_SOURCE.yards.kind === "static"
            ? {
                kind: "static" as const,
                yards: CHAZ_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 5 })),
              }
            : CHAZ_SOURCE.yards,
      };

      const store = createInMemoryPartStore();

      const transports = {
        adapters: new Map([["proxy" as const, createHttpTransportAdapter(midCrawlOutageFetch)]]),
      };

      let cursor = null;
      let nowMs = 1_700_000_000_000;
      const deferDelays: number[] = [];
      let finalOutcome: ChunkRunOutcome | null = null;

      for (let i = 0; i < 10; i += 1) {
        const out: ChunkRunOutcome = await Effect.runPromise(
          runEngineChunk({
            definition: testDef,
            day: "2026-12-29",
            runId: `chaz-midcrawl-${status}-${sharedOriginGroup ?? "own"}`,
            cursor,
            partStore: store,
            transports,
            now: () => nowMs,
            sleep: () => Effect.void,
          }),
        );

        finalOutcome = out;

        if (ChunkRunOutcome.$is("Defer")(out)) {
          expect(out.httpStatus).toBe(status);
          deferDelays.push(out.deferMs);
          cursor = out.cursor;
          nowMs += out.deferMs;
        } else if (ChunkRunOutcome.$is("Continue")(out)) {
          cursor = out.cursor;
        } else {
          break;
        }
      }

      // Exact 5m / 10m / 20m / 10m progressive backoff sequence (45m total no-progress window).
      // A shared lane caps each wait at 15 minutes.
      const expectedDelays = EXPECTED_DEFER_BACKOFF_MS.map((ms) =>
        sharedOriginGroup === undefined ? ms : Math.min(ms, 15 * 60_000),
      );

      expect(deferDelays).toEqual(expectedDelays);
      expect(deferDelays.reduce((sum, ms) => sum + ms, 0)).toBe(
        (sharedOriginGroup === undefined ? 45 : 40) * 60_000,
      );
      expect(finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);

      if (finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)) {
        expect(finalOutcome.counts.accepted).toBe(5);
      }

      // Earlier pages (contact, makes, HONDA menu, arrivals, first 4 models = 80%) were fetched
      // exactly once and never re-fetched or discarded across the 4 deferrals.
      for (const [url, count] of requestCounts) {
        if (url === targetUrl) {
          expect(count).toBe(EXPECTED_DEFER_BACKOFF_MS.length * sendsPerDeferral + 1);
        } else {
          expect(count).toBe(1);
        }
      }
    }
  });

  test("fails closed after exhausting all four 5m/10m/20m/10m (45m total) deferrals on persistent 403", async () => {
    const { pages } = buildFiveModelPages();
    const targetUrl = `${ORIGIN}/parts/HONDA/PILOT/`;

    const persistent403Fetch: FetchLike = async (input) => {
      const url = String(input);

      if (url === targetUrl) {
        return new Response("Forbidden", { status: 403, headers: { "content-type": "text/html" } });
      }

      const body = pages.get(url);

      return body !== undefined
        ? new Response(body, { status: 200, headers: { "content-type": "text/html" } })
        : new Response("Not Found", { status: 404, headers: { "content-type": "text/html" } });
    };

    const testDef = {
      ...CHAZ_SOURCE,
      yards:
        CHAZ_SOURCE.yards.kind === "static"
          ? {
              kind: "static" as const,
              yards: CHAZ_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 5 })),
            }
          : CHAZ_SOURCE.yards,
    };

    const store = createInMemoryPartStore();

    const transports = {
      adapters: new Map([["proxy" as const, createHttpTransportAdapter(persistent403Fetch)]]),
    };

    let cursor = null;
    let nowMs = 1_700_000_000_000;
    const deferDelays: number[] = [];
    let finalOutcome: ChunkRunOutcome | null = null;

    for (let i = 0; i < 10; i += 1) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: testDef,
          day: "2026-12-29",
          runId: "chaz-persistent-403",
          cursor,
          partStore: store,
          transports,
          now: () => nowMs,
          sleep: () => Effect.void,
        }),
      );

      finalOutcome = out;

      if (ChunkRunOutcome.$is("Defer")(out)) {
        deferDelays.push(out.deferMs);
        cursor = out.cursor;
        nowMs += out.deferMs;
      } else if (ChunkRunOutcome.$is("Continue")(out)) {
        cursor = out.cursor;
      } else {
        break;
      }
    }

    expect(deferDelays).toEqual([...EXPECTED_DEFER_BACKOFF_MS]);
    expect(finalOutcome !== null && ChunkRunOutcome.$is("RetryLater")(finalOutcome)).toBe(true);

    if (finalOutcome !== null && ChunkRunOutcome.$is("RetryLater")(finalOutcome)) {
      const yardOutcome = finalOutcome.outcomes[0];
      expect(yardOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(yardOutcome)).toBe(
        true,
      );

      if (yardOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(yardOutcome)) {
        expect(yardOutcome.reason).toBe("transport-blocked");
      }
    }
  });
});
