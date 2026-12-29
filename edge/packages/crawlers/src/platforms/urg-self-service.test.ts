import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import {
  URG_INVENTORY_STATEMENT,
  URG_NO_RESULTS_NOTICE,
  createUrgMultiYardMakeSource,
  createUrgMultiYardTableSource,
  createUrgPaginatedCardsSource,
  createUrgPaginatedTableSource,
  parseUrgDate,
  parseUrgPaginationNavs,
  parseUrgTable,
  urgOptionalText,
  verifyUrgFacilityScope,
} from "./urg-self-service.ts";

const DAY: IngestionDay = "2026-12-29";
const VIN_A = "1HGCM82633A004352";
const VIN_B = "1FAFP404X1F192837";
const VIN_C = "2HGFA16869H320430";
const VIN_D = "5FNRL5H67CB037475";
const VIN_DEP = "1G1ZB5ST5LF900001";

function htmlEntry(
  source: RecordedPageEntry["envelope"]["source"],
  url: string,
  bodyText: string,
  headers?: Readonly<Record<string, string>>,
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source,
      day: DAY,
      runId: `${source}-unit-test`,
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8", ...headers },
      },
    },
    bodyText,
  };
}

function makePriorVehicle(
  source: CensusVehicle["source"],
  yardCode: string,
  vin: string,
  stockNumber: string | null,
): CensusVehicle {
  return {
    source,
    vin,
    year: 2012,
    make: "Honda",
    model: "Civic",
    color: null,
    stockNumber,
    imageUrl: null,
    availableDate: "2026-12-20",
    locationCode: yardCode,
    locationName: "Test Yard",
    locationCity: "Test City",
    state: "Missouri",
    stateAbbr: "MO",
    lat: 39.0,
    lng: -94.0,
    section: null,
    row: "12",
    space: null,
    detailsUrl: null,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}

function tableRowHtml(r: {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly row: string;
  readonly date: string;
  readonly vin: string;
  readonly stock: string;
  readonly freshSet?: string;
  readonly image?: string;
}): string {
  return `<tr><th>${r.image ?? ""}</th><td>${r.year}</td><td>${r.make}</td><td>${r.model}</td><td>${r.row}</td><td>${r.date}</td><td>${r.vin}</td><td>${r.stock}</td><td>${r.freshSet ?? ""}</td></tr>`;
}

function fullTableHtml(rows: readonly string[]): string {
  return `<table class="table IISUpullTable" data-toggle="table" data-pagination="true" data-side-pagination="client">
<thead><tr><th>Image</th><th>Year</th><th>Make</th><th>Model</th><th>Row</th><th>Date</th><th>Vin</th><th>Stock #</th><th>Fresh Set</th></tr></thead>
<tbody>${rows.join("")}</tbody></table>`;
}

describe("urg-self-service primitives", () => {
  test("verifyUrgFacilityScope enforces strict-var-block, all-vars, and any-var modes", () => {
    const validStrict = `<html><head><script>var iisupullurgid = 'MO42'; var other = "ok";</script></head><body></body></html>`;
    expect(() =>
      verifyUrgFacilityScope(validStrict, "MO42", "strict-var-block", "test"),
    ).not.toThrow();

    expect(() =>
      verifyUrgFacilityScope(
        `<html><head><script>var iisupullurgid = 'OTHER';</script></head></html>`,
        "MO42",
        "strict-var-block",
        "test",
      ),
    ).toThrow(/iisupullurgid/u);

    expect(() =>
      verifyUrgFacilityScope(
        `<html><template><script>var iisupullurgid = 'MO42';</script></template></html>`,
        "MO42",
        "strict-var-block",
        "test",
      ),
    ).toThrow(/iisupullurgid/u);

    expect(() =>
      verifyUrgFacilityScope(
        `<html><script>var iisupullurgid = 'TT87,UU81';</script><script>var iisupullurgid = 'TT87,XX99';</script></html>`,
        "TT87,UU81",
        "all-vars",
        "test",
      ),
    ).toThrow(/iisupullurgid/u);

    expect(() =>
      verifyUrgFacilityScope(
        `<html><script>var iisupullurgid = 'PP93';</script></html>`,
        "PP93",
        "any-var",
        "test",
      ),
    ).not.toThrow();
  });

  test("parseUrgTable fails closed on truncated tables, changed headers, and malformed cells", () => {
    const ok = fullTableHtml([
      tableRowHtml({
        year: "2012",
        make: "HONDA",
        model: "CIVIC",
        row: "12",
        date: "2026-12-20",
        vin: VIN_A,
        stock: "260001",
      }),
    ]);

    const rows = parseUrgTable(ok, {
      label: "test",
      minRows: 1,
      maxRows: 500,
      checkBootstrapTableAttrs: true,
      requireFirstCellTh: true,
    });

    expect(rows.length).toBe(1);
    expect(rows[0]?.vin).toBe(VIN_A);

    expect(() =>
      parseUrgTable(ok.replace("</table>", ""), { label: "test", minRows: 1, maxRows: 500 }),
    ).toThrow(/missing or ambiguous/u);

    expect(() =>
      parseUrgTable(ok.replace("<th>Vin</th>", "<th>Serial</th>"), {
        label: "test",
        minRows: 1,
        maxRows: 500,
      }),
    ).toThrow(/headers changed/u);

    expect(() =>
      parseUrgTable(ok.replace("<td>260001</td>", '<td colspan="2">260001</td>'), {
        label: "test",
        minRows: 1,
        maxRows: 500,
      }),
    ).toThrow(/9 complete native cells/u);
  });

  test("parseUrgPaginationNavs rejects disagreeing navs, wrong active page, and foreign links", () => {
    const nav = (active: number, nextHref: string) =>
      `<nav class="iis-upull-pagination-wrapper"><ul>` +
      `<li class="${active === 1 ? "active" : ""}"><a href="/inventory/ANY/ANY/?k=1&view=table&pagenum=1">1</a></li>` +
      `<li class="${active === 2 ? "active" : ""}"><a href="/inventory/ANY/ANY/?k=1&view=table&pagenum=2">2</a></li>` +
      `<li><a href="${nextHref}">Next &raquo;</a></li></ul></nav>`;

    const parseUrl = (href: string) => {
      const u = URL.parse(href);

      if (u === null || u.origin !== "https://example.test") return null;
      const p = Number(u.searchParams.get("pagenum") ?? "1");

      return { page: p, canonicalUrl: u.href };
    };

    const good = nav(1, "/inventory/ANY/ANY/?k=1&view=table&pagenum=2");

    expect(
      parseUrgPaginationNavs(good + good, {
        label: "test",
        origin: "https://example.test",
        expectedPage: 1,
        maxPages: 10,
        requireTwoNavs: true,
        requirePreviousLink: true,
        parsePageFromUrl: parseUrl,
      }),
    ).toEqual({
      lastPage: 2,
      nextUrl: "https://example.test/inventory/ANY/ANY/?k=1&view=table&pagenum=2",
    });

    expect(() =>
      parseUrgPaginationNavs(good + nav(2, "/inventory/ANY/ANY/?k=1&view=table&pagenum=2"), {
        label: "test",
        origin: "https://example.test",
        expectedPage: 1,
        maxPages: 10,
        requireTwoNavs: true,
        parsePageFromUrl: parseUrl,
      }),
    ).toThrow(/disagree/u);

    expect(() =>
      parseUrgPaginationNavs(nav(1, "https://evil.test/inventory/ANY/ANY/?pagenum=2"), {
        label: "test",
        origin: "https://example.test",
        expectedPage: 1,
        maxPages: 10,
        parsePageFromUrl: parseUrl,
      }),
    ).toThrow(/foreign link/u);
  });

  test("parseUrgDate and urgOptionalText reject invalid dates and placeholders", () => {
    expect(parseUrgDate("2026-12-29", "ymd")).toBe("2026-12-29");
    expect(parseUrgDate("2026-12-29", "iso")).toBe("2026-12-29T00:00:00.000Z");
    expect(parseUrgDate("2026-02-30", "ymd")).toBeNull();
    expect(urgOptionalText("N/A")).toBeNull();
    expect(urgOptionalText("000")).toBeNull();
    expect(urgOptionalText("Row 4")).toBe("Row 4");
  });
});

describe("createUrgPaginatedTableSource fail-closed guards & Set Date tie recovery", () => {
  const origin = "https://alln1.test";
  const baseUrl = `${origin}/inventory/ANY/ANY/?k=1&view=table`;

  const demoSource = createUrgPaginatedTableSource({
    source: "alln1",
    origin,
    urgId: "MO42",
    facilityScopeMode: "strict-var-block",
    limitsPreset: "default",
    pageSize: 3,
    maxPages: 10,
    yard: {
      code: "MO42",
      name: "Demo Yard",
      operator: "Demo",
      address: "100 Main St",
      city: "Kansas City",
      state: "MO",
      postalCode: "64129",
      phone: "816-555-0100",
      email: null,
      lat: 39.07,
      lng: -94.47,
      websiteUrl: baseUrl,
      initialMinimumCount: 1,
    },
    requireInventoryStatement: true,
    verifySearchForm: true,
    checkBootstrapTableAttrs: true,
    requireFirstCellTh: true,
    requireTwoPaginationNavs: true,
    requirePreviousLink: true,
    strictEntities: true,
    pageUrl: (p) => (p === 1 ? baseUrl : `${baseUrl}&pagenum=${p}`),
    parsePageNumberFromUrl: (raw) => {
      const u = URL.parse(raw);

      if (u === null || u.origin !== origin) return null;
      const p = Number(u.searchParams.get("pagenum") ?? "1");

      return { page: p, canonicalUrl: u.href };
    },
    setDateTieRecovery: {
      searchUrl: (d) => `${baseUrl}&search=${d}`,
      maxTieSearches: 3,
    },
    vinValidation: "syntax",
    dateFormat: "ymd",
    quarantinePositions: ["HOLD"],
    parsePhoto: () => null,
    parseStock: (s) => urgOptionalText(s),
    parseRow: (r) => urgOptionalText(r),
    detailsUrl: (vin) => `${baseUrl}&search=${vin}`,
  });

  const makePageHtml = (
    page: number,
    lastPage: number,
    rows: readonly string[],
    search = "",
  ): string => {
    const form = `<form class="iis-upull-search-form" method="get" action="/inventory/ANY/ANY/"><input name="k" value="1"><input name="view" value="table"><input name="search" value="${search}"></form>`;
    const navItems: string[] = [];

    if (page > 1) {
      navItems.push(
        `<li><a href="${page - 1 === 1 ? baseUrl : `${baseUrl}&pagenum=${page - 1}`}">&laquo; Previous</a></li>`,
      );
    }

    for (let i = 1; i <= lastPage; i += 1) {
      const href = i === 1 ? baseUrl : `${baseUrl}&pagenum=${i}`;
      navItems.push(`<li class="${i === page ? "active" : ""}"><a href="${href}">${i}</a></li>`);
    }

    if (page < lastPage) {
      navItems.push(`<li><a href="${baseUrl}&pagenum=${page + 1}">Next &raquo;</a></li>`);
    }

    const nav =
      search.length > 0
        ? ""
        : `<nav class="iis-upull-pagination-wrapper"><ul>${navItems.join("")}</ul></nav>`.repeat(2);

    return `<html><head><script>var iisupullurgid = 'MO42';</script></head><body><p>${URG_INVENTORY_STATEMENT}</p>${form}${nav}${fullTableHtml(rows)}</body></html>`;
  };

  test("recovers hidden donor across a Set Date tie boundary and preserves quarantined prior car without leaking departed cars", async () => {
    const rowA = tableRowHtml({
      year: "2012",
      make: "HONDA",
      model: "CIVIC",
      row: "10",
      date: "2026-12-28",
      vin: VIN_A,
      stock: "1001",
    });

    const rowB = tableRowHtml({
      year: "2015",
      make: "FORD",
      model: "MUSTANG",
      row: "11",
      date: "2026-12-25",
      vin: VIN_B,
      stock: "1002",
    });

    const rowHidden = tableRowHtml({
      year: "2016",
      make: "HONDA",
      model: "ACCORD",
      row: "12",
      date: "2026-12-25",
      vin: VIN_C,
      stock: "1003",
    });

    const rowQuarantined = tableRowHtml({
      year: "2012",
      make: "HONDA",
      model: "ODYSSEY",
      row: "HOLD",
      date: "2026-12-20",
      vin: VIN_D,
      stock: "1004",
    });

    const rowE = tableRowHtml({
      year: "2013",
      make: "TOYOTA",
      model: "CAMRY",
      row: "09",
      date: "2026-12-29",
      vin: "4T1BF1FK3DU256789",
      stock: "1000",
    });

    const recording: RecordedRun = {
      source: "alln1",
      day: DAY,
      runId: "tie-recovery-test",
      pages: [
        htmlEntry("alln1", baseUrl, makePageHtml(1, 2, [rowE, rowA, rowB])),
        htmlEntry("alln1", `${baseUrl}&pagenum=2`, makePageHtml(2, 2, [rowB, rowQuarantined])),
        htmlEntry(
          "alln1",
          `${baseUrl}&search=2026-12-25`,
          makePageHtml(1, 1, [rowB, rowHidden], "2026-12-25"),
        ),
      ],
    };

    const priorCars = [
      makePriorVehicle("alln1", "MO42", VIN_D, "1004"),
      makePriorVehicle("alln1", "MO42", VIN_DEP, "9999"),
    ];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: demoSource,
        recording,
        priorState: {
          priorCountsByYard: new Map([["MO42", priorCars.length]]),
          priorVehiclesByYard: new Map([["MO42", priorCars]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;
    expect(res.vehicles.map((v) => v.vehicle.vin).sort()).toEqual(
      ["4T1BF1FK3DU256789", VIN_A, VIN_B, VIN_C].sort(),
    );

    const outcome = res.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
      expect(outcome.keptVehicles.map((k) => k.vin)).toEqual([VIN_D]);
    }
  });

  test("fails closed on unexpected short non-terminal page", async () => {
    const rowA = tableRowHtml({
      year: "2012",
      make: "HONDA",
      model: "CIVIC",
      row: "10",
      date: "2026-12-28",
      vin: VIN_A,
      stock: "1001",
    });

    const recording: RecordedRun = {
      source: "alln1",
      day: DAY,
      runId: "short-page-test",
      pages: [htmlEntry("alln1", baseUrl, makePageHtml(1, 2, [rowA]))],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: demoSource, recording }));
    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);
    }
  });
});

describe("createUrgMultiYardMakeSource and createUrgMultiYardTableSource fail-closed guards", () => {
  test("multi-yard make source fails closed when a make slice hits the opening broad row bound", async () => {
    const origin = "https://midway.test";

    const src = createUrgMultiYardMakeSource({
      source: "midway",
      origin,
      yards: [
        {
          code: "MO38",
          selectorLabel: "Muncie U-Pull",
          name: "Midway Muncie",
          operator: "Midway",
          address: "6345 Kansas Ave",
          city: "Kansas City",
          state: "KS",
          postalCode: "66111",
          phone: "913-287-6185",
          email: null,
          lat: 39.08,
          lng: -94.72,
          websiteUrl: `${origin}/inventory/ANY/ANY/?k=1&id=MO38&view=table`,
          initialMinimumCount: 1,
        },
      ],
      limitsPreset: "default",
      hardRowCap: 500,
      makeControlPattern: /^[A-Z0-9 /-]{1,50}$/u,
      encodeMakePath: (m) => m.replace(" ", "_").replace("/", "."),
      yardBroadUrl: (c) => `${origin}/inventory/ANY/ANY/?k=1&id=${c}&view=table`,
      yardMakeUrl: (c, m) => `${origin}/inventory/${m}/ANY/?k=1&id=${c}&view=table`,
      ownerGuard: {
        url: `${origin}/`,
        verify: (_r, c) => c.includes("Midway Muncie"),
        failureDetail: "owner changed",
      },
      parsePhoto: () => null,
      parseStock: (s) => urgOptionalText(s),
      parseRow: (r) => urgOptionalText(r),
      isMissingDescription: (v) => v.trim().length === 0,
    });

    const rowA = tableRowHtml({
      year: "2012",
      make: "HONDA",
      model: "CIVIC",
      row: "10",
      date: "2026-12-28",
      vin: VIN_A,
      stock: "1001",
    });

    const makePage = (action: string, rows: readonly string[], noResults = false) =>
      `<html><head><script src="https://cdn.example/bootstrap-table@1.21.4/dist/bootstrap-table.min.js"></script><script>var setMake = "FORD"; var setModel = "ANY"; var urgID = "MO38";</script></head><body>` +
      `<select class="upullsimpleLocation"><option value="MO38" selected>Muncie U-Pull</option></select>` +
      `<select class="upullsimpleMake"><option value="ANY">ANY</option><option value="HONDA">HONDA</option><option value="FORD">FORD</option></select>` +
      (noResults
        ? `<p>${URG_NO_RESULTS_NOTICE}</p>`
        : `<p>${URG_INVENTORY_STATEMENT}</p><form class="iis-upull-search-form" method="get" action="${action}"><input name="k" value="1"><input name="id" value="MO38"><input name="view" value="table"><input name="search" value=""></form>${fullTableHtml(rows)}`) +
      `</body></html>`;

    const recording: RecordedRun = {
      source: "midway",
      day: DAY,
      runId: "midway-cap-test",
      pages: [
        htmlEntry("midway", `${origin}/`, "<html><body>Midway Muncie</body></html>"),
        // Opening broad view only shows 1 row -> make page with 1 row hits >= openingRows cap!
        htmlEntry(
          "midway",
          `${origin}/inventory/ANY/ANY/?k=1&id=MO38&view=table`,
          makePage("/inventory/ANY/ANY/", [rowA]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/HONDA/ANY/?k=1&id=MO38&view=table`,
          makePage("/inventory/HONDA/ANY/", [rowA]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/FORD/ANY/?k=1&id=MO38&view=table`,
          makePage("/inventory/FORD/ANY/", [], true),
        ),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: src, recording }));
    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);
    }
  });

  test("multi-yard table source fails closed when location selector ignores requested yard", async () => {
    const origin = "https://upull.test";

    const src = createUrgMultiYardTableSource({
      source: "upullitwa",
      origin,
      yards: [
        {
          code: "JJ65",
          name: "Pasco",
          operator: "U-Pull-It",
          address: "802 S Oregon Ave.",
          city: "Pasco",
          state: "WA",
          postalCode: "99301",
          phone: "509-792-1452",
          email: null,
          lat: 46.22,
          lng: -119.07,
          websiteUrl: `${origin}/`,
          initialMinimumCount: 1,
        },
      ],
      limitsPreset: "default",
      maxRowsPerPage: 1000,
      maxPagesPerYard: 50,
      directoryUrl: `${origin}/inventory/ANY/ANY/?k=1&id=ANY&view=table&pagenum=1`,
      yardPageUrl: (c, p) => `${origin}/inventory/ANY/ANY/?k=1&id=${c}&view=table&pagenum=${p}`,
      yardIdPattern: /^[A-Z0-9]{2,16}$/u,
      parsePageFromUrl: (raw, id) => {
        const u = URL.parse(raw, origin);

        if (u === null || u.searchParams.get("id") !== id) return null;

        return { page: Number(u.searchParams.get("pagenum") ?? "1"), canonicalUrl: u.href };
      },
      parsePhoto: () => null,
      detailsUrl: (c, vin) => `${origin}/inventory/ANY/ANY/?k=1&id=${c}&view=table&search=${vin}`,
      minYear: 1900,
    });

    const pageHtml = (selected: string, idInNav: string) =>
      `<html><body>` +
      `<select class="upullsimpleLocation"><option value="ANY"${selected === "ANY" ? " selected" : ""}>ANY</option><option value="JJ65"${selected === "JJ65" ? " selected" : ""}>Pasco</option></select>` +
      `<nav class="iis-upull-pagination-wrapper"><ul><li class="active"><a href="${origin}/inventory/ANY/ANY/?k=1&id=${idInNav}&view=table&pagenum=1">1</a></li></ul></nav>` +
      fullTableHtml([
        tableRowHtml({
          year: "2012",
          make: "HONDA",
          model: "CIVIC",
          row: "10",
          date: "2026-12-28",
          vin: VIN_A,
          stock: "S1",
        }),
      ]) +
      `</body></html>`;

    const recording: RecordedRun = {
      source: "upullitwa",
      day: DAY,
      runId: "upull-scope-test",
      pages: [
        htmlEntry(
          "upullitwa",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&view=table&pagenum=1`,
          pageHtml("ANY", "ANY"),
        ),
        // Yard JJ65 page still has ANY selected -> filter was ignored!
        htmlEntry(
          "upullitwa",
          `${origin}/inventory/ANY/ANY/?k=1&id=JJ65&view=table&pagenum=1`,
          pageHtml("ANY", "JJ65"),
        ),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: src, recording }));
    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);
    }
  });
});

describe("createUrgPaginatedCardsSource terminal PROCESSING suffix & LAND_ROVER / DATSUN rules", () => {
  test("strips rendered setDate on terminal PROCESSING suffix and escalates LAND_ROVER / DATSUN tie recovery", async () => {
    const origin = "https://cards.test";

    const src = createUrgPaginatedCardsSource({
      source: "pickapartva",
      origin,
      combinedUrgId: "TT87,UU81",
      limitsPreset: "default",
      pageSize: 2,
      maxPages: 15,
      yards: [
        {
          code: "TT87",
          locationLabel: "Fredericksburg",
          name: "Pick-A-Part Fred",
          operator: "Pick-A-Part",
          address: "9001 Patriot Hwy",
          city: "Fredericksburg",
          state: "VA",
          postalCode: "22407",
          phone: "540-693-1028",
          email: null,
          lat: 38.27,
          lng: -77.49,
          websiteUrl: `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=1`,
          initialMinimumCount: 1,
        },
        {
          code: "UU81",
          locationLabel: "Stafford",
          name: "Pick-A-Part Stafford",
          operator: "Pick-A-Part",
          address: "164 Norman Rd.",
          city: "Stafford",
          state: "VA",
          postalCode: "22554",
          phone: "540-659-6800",
          email: null,
          lat: 38.46,
          lng: -77.36,
          websiteUrl: `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=1`,
          initialMinimumCount: 1,
        },
      ],
      catalogPageUrl: (p) => `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=${p}`,
      parseCatalogPageUrl: (raw) => {
        const u = URL.parse(raw, origin);

        if (u === null || u.origin !== origin) return null;

        return { page: Number(u.searchParams.get("pagenum") ?? "1"), canonicalUrl: u.href };
      },
      encodeMakePath: (m) => m.replaceAll(" ", "_"),
      makePattern: /^[A-Z0-9]+(?:[ -][A-Z0-9]+)*$/u,
      makeGroup: (m) => (m === "DATSUN" ? ["DATSUN", "NISSAN"] : [m]),
      searchUrl: (d, id, m) =>
        `${origin}/inventory/${m.replaceAll(" ", "_")}/ANY/?k=1&id=${id}&search=${d}`,
      verifyOwnerAndScope: (clean) => clean.includes(URG_NO_RESULTS_NOTICE),
      parseStock: (s) => (/^(?:PAP|STK)\d{6}$/u.test(s) ? s : null),
      parsePhoto: () => null,
      parseRow: (r) => urgOptionalText(r),
      isUsableText: (t) => t.trim().length > 0,
      fallbackMergedDetailsUrl: `${origin}/inventory/ANY/ANY/?k=1&id=ANY`,
    });

    const cardHtml = (c: {
      readonly stock: string;
      readonly year: string;
      readonly mm: string;
      readonly vin: string;
      readonly loc: string;
      readonly row: string;
      readonly date: string;
    }) =>
      `<div class="card-price" id="${c.stock}"><div class="car-details-uPull">` +
      `<b>Stock:</b> ${c.stock}<br><b>Year:</b> ${c.year}<br><b>Make/Model:</b> ${c.mm}<br>` +
      `<b>Vin:</b> ${c.vin}<br><b>Location:</b> ${c.loc}<br><b>Row:</b> ${c.row}<br><b>Set Date:</b> ${c.date}<br>` +
      `</div></div>`;

    const makesHtml = `<select class="upullsimpleMake"><option value="ANY" selected>ANY</option><option value="LAND ROVER">LAND ROVER</option><option value="DATSUN">DATSUN</option><option value="NISSAN">NISSAN</option></select>`;

    const wrapCatalog = (page: number, lastPage: number, cards: readonly string[]) => {
      const items: string[] = [];

      if (page > 1) {
        items.push(
          `<li><a href="${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=${page - 1}">&laquo; Previous</a></li>`,
        );
      }

      for (let i = 1; i <= lastPage; i += 1) {
        items.push(
          `<li class="${i === page ? "active" : ""}"><a href="${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=${i}">${i}</a></li>`,
        );
      }

      if (page < lastPage) {
        items.push(
          `<li><a href="${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=${page + 1}">Next &raquo;</a></li>`,
        );
      }

      return `<html><body>${makesHtml}<ul class="pagination">${items.join("")}</ul>${cards.join("")}</body></html>`;
    };

    const wrapSearch = (cards: readonly string[], empty = false) =>
      `<html><body>${makesHtml}${empty ? `<p>${URG_NO_RESULTS_NOTICE}</p>` : `<div class="iis-upull-toolbar-pagination"></div>${cards.join("")}`}</body></html>`;

    const c1 = cardHtml({
      stock: "PAP100001",
      year: "2014",
      mm: "LAND ROVER RANGE ROVER",
      vin: VIN_A,
      loc: "Fredericksburg",
      row: "101",
      date: "2026-12-20",
    });

    const c2 = cardHtml({
      stock: "PAP100002",
      year: "2015",
      mm: "NISSAN ALTIMA",
      vin: VIN_B,
      loc: "Stafford",
      row: "201",
      date: "2026-12-20",
    });

    const cHidden = cardHtml({
      stock: "PAP100003",
      year: "2016",
      mm: "LAND ROVER DISCOVERY",
      vin: VIN_C,
      loc: "Fredericksburg",
      row: "102",
      date: "2026-12-20",
    });

    const cProc = cardHtml({
      stock: "PAP100004",
      year: "2011",
      mm: "NISSAN SENTRA",
      vin: VIN_D,
      loc: "Stafford",
      row: "PROCESSING",
      date: "2026-12-28",
    });

    // Page 1 shows [c1, c2] on 2026-12-20. Page 2 repeats c2 (1 tie slot on 2026-12-20)
    // and ends with undated PROCESSING card cProc rendered with 2026-12-28 (> 2026-12-20).
    // shown(2) + slots(1) = 3 >= pageSize(2) -> splits directly to TT87 and UU81.
    // TT87 is capped at 2 cards [c1, c2? no, TT87 has c1 + cHidden -> capped at 2, finds 1/1!].
    const recording: RecordedRun = {
      source: "pickapartva",
      day: DAY,
      runId: "cards-proc-tie-test",
      pages: [
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=1`,
          wrapCatalog(1, 2, [c1, c2]),
        ),
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=2`,
          wrapCatalog(2, 2, [c2, cProc]),
        ),
        // TT87 returns c1 + cHidden -> finds 1/1 hidden donor, resolving tie immediately!
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=TT87&search=2026-12-20`,
          wrapSearch([c1, cHidden]),
        ),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: src, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(4);

    const landRover = res.vehicles.find((v) => v.vehicle.vin === VIN_C)?.vehicle;
    expect(landRover?.make).toBe("Land Rover");
    expect(landRover?.model).toBe("DISCOVERY");

    const proc = res.vehicles.find((v) => v.vehicle.vin === VIN_D)?.vehicle;
    expect(proc?.row).toBe("PROCESSING");
    expect(proc?.availableDate).toBeNull();
  });
});
