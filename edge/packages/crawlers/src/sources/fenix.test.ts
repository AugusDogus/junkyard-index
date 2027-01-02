import { describe, expect, test } from "bun:test";
import { Effect, Predicate } from "effect";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import { createHttpTransportAdapter } from "../engine/transport.ts";
import { createInMemoryPartStore, replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { FENIX_SOURCE } from "./fenix.ts";

const TEST_YARDS = {
  elmira: {
    cookie: "1",
    bodyClass: "elmira-ny",
    city: "Elmira",
    locationLabel: "Elmira, NY",
    address: "1592 Sears Road",
    csz: "Elmira, NY 14903",
    pin: "ll=42.15589,-76.86269",
    phoneDisplay: "(607) 739-3851",
    tel: "6077393851",
    link: "/elmira-ny?setLocation=elmira-ny",
  },
  binghamton: {
    cookie: "2",
    bodyClass: "binghamton-ny",
    city: "Binghamton",
    locationLabel: "Binghamton, NY",
    address: "230 Colesville Rd",
    csz: "Binghamton, NY 13904",
    pin: "ll=42.108492,-75.820253",
    phoneDisplay: "(607) 775-1900",
    tel: "6077751900",
    link: "/binghamton-ny?setLocation=binghamton-ny",
  },
  "east-syracuse": {
    cookie: "3",
    bodyClass: "east-syracuse-ny",
    city: "East Syracuse",
    locationLabel: "East Syracuse, NY",
    address: "7030 Myers Road",
    csz: "East Syracuse, NY 13057",
    pin: "!3d43.094055!4d-76.037907",
    phoneDisplay: "(315) 656-7533",
    tel: "3156567533",
    link: "/east-syracuse-ny?setLocation=east-syracuse-ny",
  },
  moultrie: {
    cookie: "4",
    bodyClass: "moultrie-ga",
    city: "Moultrie",
    locationLabel: "Moultrie, GA",
    address: "232 Industrial Road",
    csz: "Moultrie, GA 31768",
    pin: "ll=31.18786,-83.735001",
    phoneDisplay: "(229) 985-1052",
    tel: "2299851052",
    link: "/moultrie-ga?setLocation=moultrie-ga",
  },
} as const;

type TestYardCode = keyof typeof TEST_YARDS;

function buildYardCards(): string {
  const cards = Object.values(TEST_YARDS)
    .map(
      (y) =>
        `<div class="fnx-ls-location-card"><div class="fnx-ls-location-name">${y.city}</div><div class="fnx-ls-location-address">${y.address}</div><div class="fnx-ls-location-address2">${y.csz}</div><a href="https://www.google.com/maps?${y.pin}">Map</a><a href="mailto:info@fenixupull.com">Email</a><a href="tel:${y.tel}">Call</a><a href="${y.link}">Loc</a></div>`,
    )
    .join("");

  return `<div id="fullScreenLocationSelector">${cards}</div>`;
}

function buildYardFooter(code: TestYardCode): string {
  const y = TEST_YARDS[code];

  return `<footer class="fnx-footer"><div class="fnx-cell-1"><h4>Find Us</h4><p><a href="https://www.google.com/maps?${y.pin}" target="_blank" rel="noopener">${y.address}<br />${y.csz}</a><br>Email: <a href="mailto:info@fenixupull.com">info@fenixupull.com</a><br>Phone: <a href="tel:${y.phoneDisplay}">${y.phoneDisplay}</a></p></div><div class="fnx-cell-2"><a href="/${y.bodyClass}/#yard-map">Fenix U-Pull Yard Map</a></div></footer>`;
}

function buildFenixHtml(opts: {
  readonly bodyClass: string;
  readonly locationLabel: string;
  readonly sortCol: "date_placed" | "model";
  readonly order: "DESC" | "ASC";
  readonly page: number;
  readonly lastPage: number;
  readonly rows: readonly { readonly id: string; readonly vin: string; readonly model: string }[];
  readonly includeSplash?: boolean;
  readonly footerHtml?: string;
}): string {
  const opp = opts.order === "DESC" ? "ASC" : "DESC";
  const oppHref = `/recent-inventory/?sort_column=${opts.sortCol}&amp;sort_direction=${opp}&amp;pg=${opts.page}`;

  const thDate =
    opts.sortCol === "date_placed"
      ? `<th onclick="window.location.href='${oppHref}'">Date Placed In Yard</th>`
      : `<th>Date Placed In Yard</th>`;

  const thModel =
    opts.sortCol === "model"
      ? `<th onclick="window.location.href='${oppHref}'">Model</th>`
      : `<th>Model</th>`;

  const trs = opts.rows
    .map(
      (r) =>
        `<tr><td>12/28/26</td><td>Honda</td><td>${r.model}</td><td>2014</td><td>12</td><td>${r.vin}</td><td>${r.id}</td><td>${opts.locationLabel}</td><td></td><td><a href="/inventory/${r.id}/">View</a></td></tr>`,
    )
    .join("");

  const base = `/recent-inventory/?sort_column=${opts.sortCol}&amp;sort_direction=${opts.order}`;
  const splash = opts.includeSplash === false ? "" : buildYardCards();
  const footer = opts.footerHtml ?? "";

  return `<html><head><title>Inventory - Fenix U-Pull</title></head><body class="${opts.bodyClass}">${splash}<p>View the full inventory of cars placed in our yard. Our inventory is always being updated.</p>
<table id="inv-table"><thead><tr>${thDate}<th>Make</th>${thModel}<th>Year</th><th>Row</th><th>VIN</th><th>Stock Number</th><th>Location</th><th>Image</th><th></th></tr></thead><tbody>${trs}</tbody></table>
<div class="fnx-pagination"><span>${opts.page} of ${opts.lastPage}</span><a href="${base}&amp;pg=${opts.page + 1}">&gt;</a><a href="${base}&amp;pg=${opts.lastPage}">&gt;&gt;</a></div>${footer}</body></html>`;
}

describe("fenix unified-engine source", () => {
  test("triggers native model-sort fallback when date_placed DESC+ASC miss a date-tie car", () => {
    const start = FENIX_SOURCE.start();
    const fetchedAt = Date.parse("2026-12-29T06:00:00.000Z");

    const mkBody = (html: string, url: string) => ({
      finalUrl: url,
      status: 200,
      fetchedAt,
      cache: { cfCacheStatus: null, ageSeconds: null },
      contentType: "text/html",
      bytes: html.length,
      body: html,
    });

    // Simulate 2 rows on DESC page 1 (same ID repeated due to date tie -> descTotal=2, seenIds=1)
    const descHtml = buildFenixHtml({
      bodyClass: "elmira-ny",
      locationLabel: "Elmira, NY",
      sortCol: "date_placed",
      order: "DESC",
      page: 1,
      lastPage: 1,
      rows: [
        { id: "100000001", vin: "1HGCM82633A004352", model: "Accord" },
        { id: "100000001", vin: "1HGCM82633A004352", model: "Accord" },
      ],
    });

    const page1 = start.pages[0];

    if (page1 === undefined) throw new Error("expected start page");

    const out1 = FENIX_SOURCE.read(page1, mkBody(descHtml, page1.url), {
      state: start.initialState,
    });

    if (out1 instanceof Promise) throw new Error("unexpected async");
    const page2 = out1.next?.[0];

    if (page2 === undefined || out1.state === undefined) throw new Error("expected ASC page");
    expect(page2.key).toBe("fenix:elmira:date_placed:ASC:1");

    // ASC still sees only id 100000001 -> seenIds.length (1) < descTotal (2) -> triggers model ASC!
    const ascHtml = buildFenixHtml({
      bodyClass: "elmira-ny",
      locationLabel: "Elmira, NY",
      sortCol: "date_placed",
      order: "ASC",
      page: 1,
      lastPage: 1,
      rows: [
        { id: "100000001", vin: "1HGCM82633A004352", model: "Accord" },
        { id: "100000001", vin: "1HGCM82633A004352", model: "Accord" },
      ],
    });

    const out2 = FENIX_SOURCE.read(page2, mkBody(ascHtml, page2.url), {
      state: out1.state,
    });

    if (out2 instanceof Promise) throw new Error("unexpected async");
    const page3 = out2.next?.[0];

    if (page3 === undefined || out2.state === undefined) throw new Error("expected model ASC page");
    expect(out2.empty).toEqual({ kind: "confirmed-empty" });
    expect(page3.key).toBe("fenix:elmira:model:ASC:1");

    // model ASC recovers the missing car 100000002 -> moves on to binghamton!
    const modelAscHtml = buildFenixHtml({
      bodyClass: "elmira-ny",
      locationLabel: "Elmira, NY",
      sortCol: "model",
      order: "ASC",
      page: 1,
      lastPage: 1,
      rows: [
        { id: "100000001", vin: "1HGCM82633A004352", model: "Accord" },
        { id: "100000002", vin: "2HGFA16588H300001", model: "Civic" },
      ],
    });

    const out3 = FENIX_SOURCE.read(page3, mkBody(modelAscHtml, page3.url), {
      state: out2.state,
    });

    if (out3 instanceof Promise) throw new Error("unexpected async");
    expect(out3.cars?.length).toBe(1);
    expect(out3.claimedTotal).toEqual({ scope: "yard", count: 2 });
    expect(out3.next).toBeUndefined();
    expect(start.pages.map((p) => p.yardCode)).toEqual([
      "elmira",
      "binghamton",
      "east-syracuse",
      "moultrie",
    ]);
  });

  test("isolates a truncated Elmira page while Binghamton, East Syracuse, and Moultrie still publish", async () => {
    const mk = (url: string, bodyText: string): RecordedRun["pages"][number] => ({
      envelope: {
        version: 1,
        source: "fenix",
        day: "2026-12-29",
        runId: "test-isolation",
        request: { method: "GET", url },
        response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
      },
      bodyText,
    });

    const mkValid = (
      bodyClass: string,
      locationLabel: string,
      order: "DESC" | "ASC",
      id: string,
      vin: string,
    ) =>
      buildFenixHtml({
        bodyClass,
        locationLabel,
        sortCol: "date_placed",
        order,
        page: 1,
        lastPage: 1,
        rows: [{ id, vin, model: "Accord" }],
      });

    const descUrl = "https://fenixupull.com/recent-inventory/";

    const ascUrl =
      "https://fenixupull.com/recent-inventory/?sort_column=date_placed&sort_direction=ASC&pg=1";

    const recording: RecordedRun = {
      source: "fenix",
      day: "2026-12-29",
      runId: "test-isolation",
      pages: [
        mk(descUrl, "<html><body>truncated without closing tags"),
        mk(
          descUrl,
          mkValid("binghamton-ny", "Binghamton, NY", "DESC", "200000001", "1HGCM82633A004352"),
        ),
        mk(
          ascUrl,
          mkValid("binghamton-ny", "Binghamton, NY", "ASC", "200000001", "1HGCM82633A004352"),
        ),
        mk(
          descUrl,
          mkValid(
            "east-syracuse-ny",
            "East Syracuse, NY",
            "DESC",
            "300000001",
            "2HGFA16588H300001",
          ),
        ),
        mk(
          ascUrl,
          mkValid("east-syracuse-ny", "East Syracuse, NY", "ASC", "300000001", "2HGFA16588H300001"),
        ),
        mk(
          descUrl,
          mkValid("moultrie-ga", "Moultrie, GA", "DESC", "400000001", "1FAHP3FN0AW123456"),
        ),
        mk(ascUrl, mkValid("moultrie-ga", "Moultrie, GA", "ASC", "400000001", "1FAHP3FN0AW123456")),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: FENIX_SOURCE,
        recording,
        priorState: {
          priorCountsByYard: new Map([
            ["elmira", 1],
            ["binghamton", 1],
            ["east-syracuse", 1],
            ["moultrie", 1],
          ]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const tagByYard = new Map(
        res.finalOutcome.outcomes.map((o) => [
          Predicate.isTagged("AcceptedYard")(o) ? o.yard.code : o.code,
          o._tag,
        ]),
      );

      expect(tagByYard.get("elmira")).toBe("KeptYard");
      expect(tagByYard.get("binghamton")).toBe("AcceptedYard");
      expect(tagByYard.get("east-syracuse")).toBe("AcceptedYard");
      expect(tagByYard.get("moultrie")).toBe("AcceptedYard");
    }
  });

  test("validates persistent yard footer provenance after fnx_splash=1 suppresses the splash overlay", async () => {
    const seenCookies: string[] = [];

    const yardByCookie = new Map<string, TestYardCode>([
      ["1", "elmira"],
      ["2", "binghamton"],
      ["3", "east-syracuse"],
      ["4", "moultrie"],
    ]);

    const sampleRowByYard: Readonly<
      Record<TestYardCode, { readonly id: string; readonly vin: string; readonly model: string }>
    > = {
      elmira: { id: "100000001", vin: "1HGCM82633A004352", model: "Accord" },
      binghamton: { id: "200000001", vin: "2HGFA16588H300001", model: "Civic" },
      "east-syracuse": { id: "300000001", vin: "1FAHP3FN0AW123456", model: "Focus" },
      moultrie: { id: "400000001", vin: "1G1ZE5ST1HF123456", model: "Malibu" },
    };

    const http = createHttpTransportAdapter(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const cookieHeader = new Headers(init?.headers).get("cookie") ?? "";
      seenCookies.push(cookieHeader);

      const locMatch = /\bfnx_location=(\d+)/u.exec(cookieHeader);
      const yardCode = locMatch?.[1] !== undefined ? yardByCookie.get(locMatch[1]) : undefined;

      if (yardCode === undefined) {
        throw new Error(`Missing fnx_location cookie: ${cookieHeader}`);
      }

      const yard = TEST_YARDS[yardCode];
      const hasSplashCookie = /\bfnx_splash=1\b/u.test(cookieHeader);
      const order = url.searchParams.get("sort_direction") === "ASC" ? "ASC" : "DESC";

      const html = buildFenixHtml({
        bodyClass: yard.bodyClass,
        locationLabel: yard.locationLabel,
        sortCol: "date_placed",
        order,
        page: 1,
        lastPage: 1,
        rows: [sampleRowByYard[yardCode]],
        includeSplash: !hasSplashCookie,
        footerHtml: buildYardFooter(yardCode),
      });

      const headers = new Headers({ "content-type": "text/html; charset=UTF-8" });

      if (!hasSplashCookie) {
        headers.append("set-cookie", "fnx_splash=1; Max-Age=86400; path=/");
      }

      return new Response(html, { status: 200, headers });
    });

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition: FENIX_SOURCE,
        day: "2026-12-31",
        runId: "fenix-splash-cookie-jar",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", http]]) },
        now: () => Date.parse("2026-12-31T06:16:00.000Z"),
        sleep: () => Effect.void,
      }),
    );

    expect(seenCookies.length).toBe(8);
    expect(seenCookies[0]).toBe("fnx_location=1");

    for (const cookie of seenCookies.slice(1)) {
      expect(cookie).toContain("fnx_splash=1");
    }

    expect(ChunkRunOutcome.$is("Complete")(outcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(outcome)) {
      const tagByYard = new Map(
        outcome.outcomes.map((o) => [
          Predicate.isTagged("AcceptedYard")(o) ? o.yard.code : o.code,
          o._tag,
        ]),
      );

      expect(tagByYard.get("elmira")).toBe("AcceptedYard");
      expect(tagByYard.get("binghamton")).toBe("AcceptedYard");
      expect(tagByYard.get("east-syracuse")).toBe("AcceptedYard");
      expect(tagByYard.get("moultrie")).toBe("AcceptedYard");

      // The splash cards and each yard's footer both agree with our details.
      expect(outcome.contactChecks.map((c) => [c.yard, c.changes.length])).toEqual([
        ["elmira", 0],
        ["binghamton", 0],
        ["east-syracuse", 0],
        ["moultrie", 0],
      ]);
    }
  });

  test("fails closed when splash overlay is suppressed and footer provenance is missing or altered", () => {
    const start = FENIX_SOURCE.start();
    const page1 = start.pages[0];

    if (page1 === undefined) throw new Error("expected elmira start page");

    const mkBody = (html: string) => ({
      finalUrl: page1.url,
      status: 200,
      fetchedAt: Date.parse("2026-12-31T06:16:00.000Z"),
      cache: { cfCacheStatus: null, ageSeconds: null },
      contentType: "text/html",
      bytes: html.length,
      body: html,
    });

    const baseOpts = {
      bodyClass: "elmira-ny",
      locationLabel: "Elmira, NY",
      sortCol: "date_placed" as const,
      order: "DESC" as const,
      page: 1,
      lastPage: 1,
      rows: [{ id: "100000001", vin: "1HGCM82633A004352", model: "Accord" }],
      includeSplash: false,
    };

    // Missing footer altogether
    expect(() =>
      FENIX_SOURCE.read(page1, mkBody(buildFenixHtml(baseOpts)), { state: start.initialState }),
    ).toThrow("Fenix yard identity or page link changed for elmira.");

    // Wrong yard's footer (Binghamton contact on an Elmira page)
    expect(() =>
      FENIX_SOURCE.read(
        page1,
        mkBody(buildFenixHtml({ ...baseOpts, footerHtml: buildYardFooter("binghamton") })),
        { state: start.initialState },
      ),
    ).toThrow("Fenix yard identity or page link changed for elmira.");

    // A changed pin and phone on Elmira's own footer are reported and do not stop its cars
    const changed = FENIX_SOURCE.read(
      page1,
      mkBody(
        buildFenixHtml({
          ...baseOpts,
          footerHtml: buildYardFooter("elmira")
            .replace("42.15589", "42.99999")
            .replaceAll("(607) 739-3851", "(607) 555-0199"),
        }),
      ),
      { state: start.initialState },
    );

    if (changed instanceof Promise) throw new Error("expected a synchronous read");

    expect(changed.cars).toHaveLength(1);
    expect(changed.contacts).toEqual([
      {
        kind: "values",
        yardCode: "elmira",
        values: {
          address: "1592 Sears Road",
          postalCode: "14903",
          phone: "(607) 555-0199",
          email: "info@fenixupull.com",
          mapUrl: "https://www.google.com/maps?ll=42.99999,-76.86269",
        },
      },
    ]);

    // Another business on the same page stops the yard, even with Elmira's own footer
    expect(() =>
      FENIX_SOURCE.read(
        page1,
        mkBody(
          buildFenixHtml({ ...baseOpts, footerHtml: buildYardFooter("elmira") }).replaceAll(
            "Fenix U-Pull",
            "Corning Auto Parts",
          ),
        ),
        { state: start.initialState },
      ),
    ).toThrow("Fenix active inventory ownership or public scope changed for elmira.");

    // Broken #fullScreenLocationSelector still fails even if footer is intact
    const brokenSplash = buildFenixHtml({
      ...baseOpts,
      includeSplash: false,
      footerHtml: buildYardFooter("elmira"),
    }).replace(
      '<body class="elmira-ny">',
      '<body class="elmira-ny"><div id="fullScreenLocationSelector"></div>',
    );

    expect(() =>
      FENIX_SOURCE.read(page1, mkBody(brokenSplash), { state: start.initialState }),
    ).toThrow("Fenix yard identity or page link changed for elmira.");
  });
});
