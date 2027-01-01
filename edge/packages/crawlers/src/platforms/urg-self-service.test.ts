import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import {
  createHttpTransportAdapter,
  type TransportAdapter,
  type TransportRegistry,
} from "../engine/transport.ts";
import {
  createInMemoryPartStore,
  replayRecordedRun,
  type RecordedPageEntry,
  type RecordedRun,
} from "../testing/replay.ts";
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
const VIN_E = "4T1BF1FK3DU256789";
const VIN_DEP = "1G1ZB5ST5LF900001";
const VIN_HOLD = "1G1AB1F56A7177211";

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

function fullTableHtml(rows: readonly string[], extraTbodyText = ""): string {
  return `<table class="table IISUpullTable" data-toggle="table" data-pagination="true" data-side-pagination="client">
<thead><tr><th>Image</th><th>Year</th><th>Make</th><th>Model</th><th>Row</th><th>Date</th><th>Vin</th><th>Stock #</th><th>Fresh Set</th></tr></thead>
<tbody>${rows.join("")}${extraTbodyText}</tbody></table>`;
}

describe("urg-self-service primitives", () => {
  test("verifyUrgFacilityScope enforces strict-var-block, all-vars, and all-vars-ci modes", () => {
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
        `<html><script>var iisupullurgid = 'pp93';</script></html>`,
        "PP93",
        "all-vars-ci",
        "test",
      ),
    ).not.toThrow();

    expect(() =>
      verifyUrgFacilityScope(
        `<html><script>var iisupullurgid = 'PP93';</script><script>var iisupullurgid = 'BAD1';</script></html>`,
        "PP93",
        "all-vars-ci",
        "test",
      ),
    ).toThrow(/iisupullurgid/u);
  });

  test("parseUrgTable fails closed on truncated tables, changed headers, malformed cells, and PHP/MySQL errors in tbody", () => {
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

    // PHP / MySQL error text inside empty <tbody> must NEVER pass as valid empty table.
    const phpErrorTable = fullTableHtml(
      [],
      "Warning: mysqli_query(): MySQL server has gone away in /var/www/upull.php on line 42",
    );

    expect(() => parseUrgTable(phpErrorTable, { label: "test", minRows: 0, maxRows: 500 })).toThrow(
      /stray tbody content/u,
    );
  });

  test("parseUrgPaginationNavs rejects disagreeing navs, wrong active page, missing navs, and foreign links", () => {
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

    expect(() =>
      parseUrgPaginationNavs("<html><body>No pager</body></html>", {
        label: "test",
        origin: "https://example.test",
        expectedPage: 1,
        maxPages: 10,
        parsePageFromUrl: parseUrl,
      }),
    ).toThrow(/missing/u);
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
    pageSize: 9,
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
    strictRowUniqueness: true,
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
    quarantinePositions: ["HOLD", "YARD VAN", "REBUILDER"],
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
    const rowE = tableRowHtml({
      year: "2013",
      make: "TOYOTA",
      model: "CAMRY",
      row: "09",
      date: "2026-12-29",
      vin: VIN_E,
      stock: "1000",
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

    const extraRows = Array.from({ length: 6 }, (_, idx) =>
      tableRowHtml({
        year: "2014",
        make: "TOYOTA",
        model: "COROLLA",
        row: `0${idx + 1}`,
        date: "2026-12-29",
        vin: `2T1BURHE0EC${String(100000 + idx)}`,
        stock: `200${idx}`,
      }),
    );

    const recording: RecordedRun = {
      source: "alln1",
      day: DAY,
      runId: "tie-recovery-test",
      pages: [
        htmlEntry("alln1", baseUrl, makePageHtml(1, 2, [...extraRows, rowE, rowA, rowB])),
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
    expect(res.vehicles.length).toBe(10);
    expect(res.vehicles.map((v) => v.vehicle.vin)).toContain(VIN_C);
    expect(res.vehicles.map((v) => v.vehicle.vin)).not.toContain(VIN_D);
    expect(res.vehicles.map((v) => v.vehicle.vin)).not.toContain(VIN_DEP);

    const outcome = res.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
      expect(outcome.keptVehicles.map((k) => k.vin)).toEqual([VIN_D]);
    }
  });

  test("fails closed on unexpected short non-terminal page and on repeated page 2 rows", async () => {
    const rowE = tableRowHtml({
      year: "2013",
      make: "TOYOTA",
      model: "CAMRY",
      row: "09",
      date: "2026-12-29",
      vin: VIN_E,
      stock: "1000",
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

    const rowB = tableRowHtml({
      year: "2015",
      make: "FORD",
      model: "MUSTANG",
      row: "11",
      date: "2026-12-25",
      vin: VIN_B,
      stock: "1002",
    });

    const shortRecording: RecordedRun = {
      source: "alln1",
      day: DAY,
      runId: "short-page-test",
      pages: [htmlEntry("alln1", baseUrl, makePageHtml(1, 2, [rowA]))],
    };

    const shortRes = await Effect.runPromise(
      replayRecordedRun({ definition: demoSource, recording: shortRecording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(shortRes.finalOutcome)).toBe(true);

    // Page 2 repeats page 1's rows -> must fail closed!
    const repeatRecording: RecordedRun = {
      source: "alln1",
      day: DAY,
      runId: "repeat-page-test",
      pages: [
        htmlEntry("alln1", baseUrl, makePageHtml(1, 2, [rowE, rowA, rowB])),
        htmlEntry("alln1", `${baseUrl}&pagenum=2`, makePageHtml(2, 2, [rowE, rowA, rowB])),
      ],
    };

    const repeatRes = await Effect.runPromise(
      replayRecordedRun({ definition: demoSource, recording: repeatRecording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(repeatRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(repeatRes.finalOutcome)) {
      const outcome = repeatRes.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);
    }
  });

  describe("quarantined rows that share a VIN", () => {
    type Row = Parameters<typeof tableRowHtml>[0];

    const floorRow = (idx: number, overrides: Partial<Row> = {}): Row => ({
      year: "2014",
      make: "TOYOTA",
      model: "COROLLA",
      row: "12",
      date: "2026-12-30",
      vin: `2T1BURHE0EC${String(100000 + idx)}`,
      stock: String(300000 + idx),
      ...overrides,
    });

    const holdRow = (stock: string, overrides: Partial<Row> = {}): Row => ({
      year: "2010",
      make: "CHEVROLET",
      model: "COBALT",
      row: "HOLD",
      date: "2026-12-30",
      vin: VIN_HOLD,
      stock,
      freshSet: "Fresh Set",
      ...overrides,
    });

    const floorRows = Array.from({ length: 20 }, (_, idx) => floorRow(idx));

    const replayRows = (
      rows: readonly Row[],
      opts: {
        readonly search?: { readonly date: string; readonly rows: readonly Row[] };
        readonly priorCars?: readonly CensusVehicle[];
      } = {},
    ) => {
      const lastPage = Math.ceil(rows.length / 9);

      const pages = Array.from({ length: lastPage }, (_, idx) =>
        htmlEntry(
          "alln1",
          idx === 0 ? baseUrl : `${baseUrl}&pagenum=${idx + 1}`,
          makePageHtml(idx + 1, lastPage, rows.slice(idx * 9, idx * 9 + 9).map(tableRowHtml)),
        ),
      );

      if (opts.search !== undefined) {
        const { date, rows: found } = opts.search;
        pages.push(
          htmlEntry(
            "alln1",
            `${baseUrl}&search=${date}`,
            makePageHtml(1, 1, found.map(tableRowHtml), date),
          ),
        );
      }

      const priorCars = opts.priorCars ?? [];

      return Effect.runPromise(
        replayRecordedRun({
          definition: demoSource,
          recording: { source: "alln1", day: DAY, runId: "quarantined-vin-test", pages },
          priorState: {
            priorCountsByYard: new Map([["MO42", priorCars.length]]),
            priorVehiclesByYard: new Map([["MO42", priorCars]]),
          },
        }),
      );
    };

    const stocksOf = (res: Awaited<ReturnType<typeof replayRows>>) =>
      res.vehicles.map((v) => v.vehicle.stockNumber).sort();

    const rejectedOf = (res: Awaited<ReturnType<typeof replayRows>>) =>
      res.rejectedDetails.map((r) => [r.reason, r.vin, r.context?.stockNumber]);

    const keptDetail = (res: Awaited<ReturnType<typeof replayRows>>): string | null => {
      if (!ChunkRunOutcome.$is("Failed")(res.finalOutcome)) return null;
      const outcome = res.finalOutcome.outcomes[0];

      return outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)
        ? outcome.detail
        : null;
    };

    test("rejects both HOLD rows and accepts every yard-floor car", async () => {
      const res = await replayRows([holdRow("262694"), holdRow("262693"), ...floorRows]);

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
      expect(stocksOf(res)).toEqual(floorRows.map((r) => r.stock));
      expect(rejectedOf(res)).toEqual([
        ['Quarantined position "HOLD".', VIN_HOLD, "262694"],
        ['Quarantined position "HOLD".', VIN_HOLD, "262693"],
      ]);
    });

    test.each(["before", "after"])(
      "accepts the yard-floor car when a HOLD row with its VIN is listed %s it",
      async (position) => {
        const floor = floorRow(50, { vin: VIN_HOLD, year: "2010" });
        const hold = holdRow("262694");
        const pair = position === "before" ? [hold, floor] : [floor, hold];

        const res = await replayRows([...pair, ...floorRows], {
          priorCars: [makePriorVehicle("alln1", "MO42", VIN_HOLD, "262694")],
        });

        expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
        expect(stocksOf(res)).toEqual([...floorRows, floor].map((r) => r.stock));
        expect(rejectedOf(res)).toEqual([['Quarantined position "HOLD".', VIN_HOLD, "262694"]]);

        if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;
        const outcome = res.finalOutcome.outcomes[0];
        expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(
          true,
        );

        if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
          expect(outcome.keptVehicles).toEqual([]);
        }
      },
    );

    test.each<[string, readonly [Row, Row]]>([
      ["HOLD rows share a stock number", [holdRow("262694"), holdRow("262694", { vin: VIN_D })]],
      ["HOLD rows are identical", [holdRow("262694"), holdRow("262694")]],
      ["HOLD rows without a stock number are identical", [holdRow(""), holdRow("")]],
      ["yard-floor rows share a VIN", [floorRow(50), floorRow(51, { vin: floorRow(50).vin })]],
    ])("fails closed when two %s", async (_name, pair) => {
      const res = await replayRows([...pair, ...floorRows]);

      expect(keptDetail(res)).toContain("page 1 repeated a donor VIN, stock, or record");
      expect(res.vehicles).toEqual([]);
    });

    // HOLD row 262694 ends page 2 and starts page 3, so one car of its Set Date is hidden.
    const tieDate = "2026-12-25";
    const shownHold = holdRow("262694", { date: tieDate });

    const tieRows = [
      ...floorRows.slice(0, 17),
      shownHold,
      shownHold,
      ...floorRows.slice(17).map((r) => ({ ...r, date: "2026-12-20" })),
    ];

    test("recovers a hidden HOLD row that shares a VIN across a Set Date tie", async () => {
      const res = await replayRows(tieRows, {
        search: { date: tieDate, rows: [shownHold, holdRow("262693", { date: tieDate })] },
      });

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
      expect(stocksOf(res)).toEqual(floorRows.map((r) => r.stock));
      expect(rejectedOf(res).map(([, , stock]) => stock)).toEqual(["262694", "262693"]);
    });

    test.each(["HOLD", "YARD VAN", "REBUILDER"])(
      "recovers a hidden %s row that shares a VIN with a yard-floor car from page 1",
      async (position) => {
        const { vin } = floorRow(0);
        const hidden = holdRow("262693", { row: position, date: tieDate, vin, year: "2014" });

        const res = await replayRows(tieRows, {
          search: { date: tieDate, rows: [shownHold, hidden] },
        });

        expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
        expect(stocksOf(res)).toEqual(floorRows.map((r) => r.stock));
        expect(rejectedOf(res)).toEqual([
          ['Quarantined position "HOLD".', VIN_HOLD, "262694"],
          [`Quarantined position "${position}".`, vin, "262693"],
        ]);
      },
    );

    test.each<[string, Row]>([
      ["yard-floor VIN", floorRow(50, { date: tieDate, vin: floorRow(0).vin })],
      ["stock number on a HOLD row", holdRow(floorRow(0).stock, { date: tieDate })],
    ])("fails closed when a Set Date search repeats a %s", async (_name, hidden) => {
      const res = await replayRows(tieRows, {
        search: { date: tieDate, rows: [shownHold, hidden] },
      });

      expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
      expect(keptDetail(res)).toContain("repeated an already admitted VIN, stock, or record");
    });
  });
});

describe("createUrgMultiYardMakeSource witness, empty-tbody, and PHP error guards", () => {
  const origin = "https://midway.test";

  const makeTwoYardMidway = () =>
    createUrgMultiYardMakeSource({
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
        {
          code: "MO09",
          selectorLabel: "Liberty U-Pull",
          name: "Midway Liberty",
          operator: "Midway",
          address: "1101 Old State Hwy 210",
          city: "Liberty",
          state: "MO",
          postalCode: "64068",
          phone: "816-781-4886",
          email: null,
          lat: 39.19,
          lng: -94.4,
          websiteUrl: `${origin}/inventory/ANY/ANY/?k=1&id=MO09&view=table`,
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
        verify: (_r, c) => c.includes("Midway Muncie") && c.includes("Midway Liberty"),
        failureDetail: "owner changed",
      },
      parsePhoto: () => null,
      parseStock: (s) => urgOptionalText(s),
      parseRow: (r) => urgOptionalText(r),
      isMissingDescription: (v) => v.trim().length === 0,
    });

  const makePage = (
    yardCode: string,
    yardLabel: string,
    action: string,
    rows: readonly string[],
    opts?: {
      readonly noResults?: boolean;
      readonly makeScript?: string;
      readonly extraTbodyText?: string;
    },
  ) =>
    `<html><head><script src="https://cdn.example/bootstrap-table@1.21.4/dist/bootstrap-table.min.js"></script><script>var setMake = "${opts?.makeScript ?? "ISUZU"}"; var setModel = "ANY"; var urgID = "${yardCode}";</script></head><body>` +
    `<select class="upullsimpleLocation"><option value="${yardCode}" selected>${yardLabel}</option></select>` +
    `<select class="upullsimpleMake"><option value="ANY">ANY</option><option value="HONDA">HONDA</option><option value="FORD">FORD</option><option value="ISUZU">ISUZU</option></select>` +
    (opts?.noResults === true
      ? `<p>${URG_NO_RESULTS_NOTICE}</p>`
      : `<p>${URG_INVENTORY_STATEMENT}</p><form class="iis-upull-search-form" method="get" action="${action}"><input name="k" value="1"><input name="id" value="${yardCode}"><input name="view" value="table"><input name="search" value=""></form>${fullTableHtml(rows, opts?.extraTbodyText ?? "")}`) +
    `</body></html>`;

  const rowHonda = tableRowHtml({
    year: "2012",
    make: "HONDA",
    model: "CIVIC",
    row: "10",
    date: "2026-12-28",
    vin: VIN_A,
    stock: "1001",
  });

  const rowFord = tableRowHtml({
    year: "2015",
    make: "FORD",
    model: "MUSTANG",
    row: "11",
    date: "2026-12-28",
    vin: VIN_B,
    stock: "1002",
  });

  const rowLibertyHonda = tableRowHtml({
    year: "2016",
    make: "HONDA",
    model: "ACCORD",
    row: "20",
    date: "2026-12-28",
    vin: VIN_C,
    stock: "2001",
  });

  const rowLibertyFord = tableRowHtml({
    year: "2013",
    make: "FORD",
    model: "FUSION",
    row: "21",
    date: "2026-12-28",
    vin: VIN_D,
    stock: "2002",
  });

  test("empty FORD table when opening page listed Fords holds MO38 while MO09 publishes cleanly, and empty ISUZU tbody passes", async () => {
    const src = makeTwoYardMidway();

    const recording: RecordedRun = {
      source: "midway",
      day: DAY,
      runId: "midway-witness-test",
      pages: [
        htmlEntry("midway", `${origin}/`, "<html><body>Midway Muncie Midway Liberty</body></html>"),
        // MO38 opening lists 1 HONDA + 1 FORD (openingRows = 2).
        htmlEntry(
          "midway",
          `${origin}/inventory/ANY/ANY/?k=1&id=MO38&view=table`,
          makePage("MO38", "Muncie U-Pull", "/inventory/ANY/ANY/", [rowHonda, rowFord]),
        ),
        // MO09 opening lists 1 HONDA + 1 FORD (openingRows = 2).
        htmlEntry(
          "midway",
          `${origin}/inventory/ANY/ANY/?k=1&id=MO09&view=table`,
          makePage("MO09", "Liberty U-Pull", "/inventory/ANY/ANY/", [
            rowLibertyHonda,
            rowLibertyFord,
          ]),
        ),
        // MO38 makes: HONDA ok, FORD returns EMPTY tbody despite opening witness listing FORD -> holds MO38!
        htmlEntry(
          "midway",
          `${origin}/inventory/HONDA/ANY/?k=1&id=MO38&view=table`,
          makePage("MO38", "Muncie U-Pull", "/inventory/HONDA/ANY/", [rowHonda]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/FORD/ANY/?k=1&id=MO38&view=table`,
          makePage("MO38", "Muncie U-Pull", "/inventory/FORD/ANY/", []),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/ISUZU/ANY/?k=1&id=MO38&view=table`,
          makePage("MO38", "Muncie U-Pull", "/inventory/ISUZU/ANY/", []),
        ),
        // MO09 makes: HONDA ok, FORD ok, ISUZU legitimately empty tbody (0 opening ISUZUs) -> MO09 publishes!
        htmlEntry(
          "midway",
          `${origin}/inventory/HONDA/ANY/?k=1&id=MO09&view=table`,
          makePage("MO09", "Liberty U-Pull", "/inventory/HONDA/ANY/", [rowLibertyHonda]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/FORD/ANY/?k=1&id=MO09&view=table`,
          makePage("MO09", "Liberty U-Pull", "/inventory/FORD/ANY/", [rowLibertyFord]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/ISUZU/ANY/?k=1&id=MO09&view=table`,
          makePage("MO09", "Liberty U-Pull", "/inventory/ISUZU/ANY/", []),
        ),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: src, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const mo38 = res.finalOutcome.outcomes.find(
      (o) => (VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code) === "MO38",
    );

    const mo09 = res.finalOutcome.outcomes.find(
      (o) => (VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code) === "MO09",
    );

    expect(mo38 !== undefined && VerifiedYardOutcomes.$is("KeptYard")(mo38)).toBe(true);
    expect(mo09 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(mo09)).toBe(true);
    expect(res.vehicles.map((v) => v.vehicle.vin).sort()).toEqual([VIN_C, VIN_D].sort());
  });

  test("PHP/MySQL error text inside empty tbody fails closed (never confirmed-empty)", async () => {
    const src = makeTwoYardMidway();

    const recording: RecordedRun = {
      source: "midway",
      day: DAY,
      runId: "midway-php-error-test",
      pages: [
        htmlEntry("midway", `${origin}/`, "<html><body>Midway Muncie Midway Liberty</body></html>"),
        htmlEntry(
          "midway",
          `${origin}/inventory/ANY/ANY/?k=1&id=MO38&view=table`,
          makePage("MO38", "Muncie U-Pull", "/inventory/ANY/ANY/", [rowHonda, rowFord]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/ANY/ANY/?k=1&id=MO09&view=table`,
          makePage("MO09", "Liberty U-Pull", "/inventory/ANY/ANY/", [
            rowLibertyHonda,
            rowLibertyFord,
          ]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/HONDA/ANY/?k=1&id=MO38&view=table`,
          makePage("MO38", "Muncie U-Pull", "/inventory/HONDA/ANY/", [rowHonda]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/FORD/ANY/?k=1&id=MO38&view=table`,
          makePage("MO38", "Muncie U-Pull", "/inventory/FORD/ANY/", [rowFord]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/ISUZU/ANY/?k=1&id=MO38&view=table`,
          makePage("MO38", "Muncie U-Pull", "/inventory/ISUZU/ANY/", [], {
            extraTbodyText: "Fatal error: Allowed memory size exhausted in /var/www/index.php",
          }),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/HONDA/ANY/?k=1&id=MO09&view=table`,
          makePage("MO09", "Liberty U-Pull", "/inventory/HONDA/ANY/", [rowLibertyHonda]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/FORD/ANY/?k=1&id=MO09&view=table`,
          makePage("MO09", "Liberty U-Pull", "/inventory/FORD/ANY/", [rowLibertyFord]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/ISUZU/ANY/?k=1&id=MO09&view=table`,
          makePage("MO09", "Liberty U-Pull", "/inventory/ISUZU/ANY/", [], { noResults: true }),
        ),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: src, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const mo38 = res.finalOutcome.outcomes.find(
      (o) => (VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code) === "MO38",
    );

    const mo09 = res.finalOutcome.outcomes.find(
      (o) => (VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code) === "MO09",
    );

    expect(mo38 !== undefined && VerifiedYardOutcomes.$is("KeptYard")(mo38)).toBe(true);
    expect(mo09 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(mo09)).toBe(true);
  });

  test("multi-yard make source fails closed when a make slice hits the opening broad row bound", async () => {
    const src = makeTwoYardMidway();

    const recording: RecordedRun = {
      source: "midway",
      day: DAY,
      runId: "midway-cap-test",
      pages: [
        htmlEntry("midway", `${origin}/`, "<html><body>Midway Muncie Midway Liberty</body></html>"),
        // Opening broad view only shows 1 row -> make page with 1 row hits >= openingRows cap!
        htmlEntry(
          "midway",
          `${origin}/inventory/ANY/ANY/?k=1&id=MO38&view=table`,
          makePage("MO38", "Muncie U-Pull", "/inventory/ANY/ANY/", [rowHonda]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/ANY/ANY/?k=1&id=MO09&view=table`,
          makePage("MO09", "Liberty U-Pull", "/inventory/ANY/ANY/", [rowLibertyHonda]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/HONDA/ANY/?k=1&id=MO38&view=table`,
          makePage("MO38", "Muncie U-Pull", "/inventory/HONDA/ANY/", [rowHonda]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/FORD/ANY/?k=1&id=MO38&view=table`,
          makePage("MO38", "Muncie U-Pull", "/inventory/FORD/ANY/", [], {
            noResults: true,
            makeScript: "FORD",
          }),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/ISUZU/ANY/?k=1&id=MO38&view=table`,
          makePage("MO38", "Muncie U-Pull", "/inventory/ISUZU/ANY/", [], { noResults: true }),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/HONDA/ANY/?k=1&id=MO09&view=table`,
          makePage("MO09", "Liberty U-Pull", "/inventory/HONDA/ANY/", [rowLibertyHonda]),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/FORD/ANY/?k=1&id=MO09&view=table`,
          makePage("MO09", "Liberty U-Pull", "/inventory/FORD/ANY/", [], {
            noResults: true,
            makeScript: "FORD",
          }),
        ),
        htmlEntry(
          "midway",
          `${origin}/inventory/ISUZU/ANY/?k=1&id=MO09&view=table`,
          makePage("MO09", "Liberty U-Pull", "/inventory/ISUZU/ANY/", [], { noResults: true }),
        ),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: src, recording }));
    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
  });
});

describe("createUrgMultiYardTableSource scope and chunk resume", () => {
  test("fails closed when location selector ignores requested yard", async () => {
    const origin = "https://upull.test";

    const src = createUrgMultiYardTableSource({
      source: "upullitwa",
      origin,
      requiredFacilityUrgIds: ["JJ65"],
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
      `<html><head><script>var iisupullurgid = 'JJ65';</script></head><body>` +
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
        htmlEntry(
          "upullitwa",
          `${origin}/inventory/ANY/ANY/?k=1&id=JJ65&view=table&pagenum=1`,
          pageHtml("ANY", "JJ65"),
        ),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: src, recording }));
    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
  });

  test("resumes cleanly across multiple chunks with maxPagesPerChunk=1 without duplicating vehicles", async () => {
    const origin = "https://upull-resume.test";

    const baseSrc = createUrgMultiYardTableSource({
      source: "upullitwa",
      origin,
      requiredFacilityUrgIds: ["JJ65", "UU43"],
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
        {
          code: "UU43",
          name: "Spokane",
          operator: "U-Pull-It",
          address: "5511 E Trent Ave.",
          city: "Spokane",
          state: "WA",
          postalCode: "99212",
          phone: "509-535-7777",
          email: null,
          lat: 47.67,
          lng: -117.33,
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

    const chunkedSrc = {
      ...baseSrc,
      site: {
        ...baseSrc.site,
        limits: {
          ...baseSrc.site.limits,
          maxPagesPerChunk: {
            value: 1,
            reason: "Force one page per chunk to verify multi-chunk cursor resume.",
          },
        },
      },
    };

    const pageHtml = (
      selected: string,
      page: number,
      totalPages: number,
      rows: readonly string[],
    ) => {
      const pageHref = (p: number) =>
        `${origin}/inventory/ANY/ANY/?k=1&id=${selected}&view=table&pagenum=${p}`;

      const parts: string[] = [];

      if (page > 1) {
        parts.push(`<li><a href="${pageHref(page - 1)}">Previous</a></li>`);
      }

      for (let p = 1; p <= totalPages; p += 1) {
        parts.push(
          `<li${p === page ? ' class="active"' : ""}><a href="${pageHref(p)}">${p}</a></li>`,
        );
      }

      if (page < totalPages) {
        parts.push(`<li><a href="${pageHref(page + 1)}">Next</a></li>`);
      }

      const navItems = parts.join("");

      return (
        `<html><head><script>var iisupullurgid = 'JJ65,UU43';</script></head><body>` +
        `<select class="upullsimpleLocation">` +
        `<option value="ANY"${selected === "ANY" ? " selected" : ""}>ANY</option>` +
        `<option value="JJ65"${selected === "JJ65" ? " selected" : ""}>Pasco</option>` +
        `<option value="UU43"${selected === "UU43" ? " selected" : ""}>Spokane</option>` +
        `</select>` +
        `<nav class="iis-upull-pagination-wrapper"><ul>${navItems}</ul></nav>` +
        fullTableHtml(rows) +
        `</body></html>`
      );
    };

    const recording: RecordedRun = {
      source: "upullitwa",
      day: DAY,
      runId: "upull-chunk-resume",
      pages: [
        htmlEntry(
          "upullitwa",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&view=table&pagenum=1`,
          pageHtml("ANY", 1, 1, [
            tableRowHtml({
              year: "2012",
              make: "HONDA",
              model: "CIVIC",
              row: "10",
              date: "2026-12-28",
              vin: VIN_A,
              stock: "J1",
            }),
          ]),
        ),
        htmlEntry(
          "upullitwa",
          `${origin}/inventory/ANY/ANY/?k=1&id=JJ65&view=table&pagenum=1`,
          pageHtml("JJ65", 1, 2, [
            tableRowHtml({
              year: "2012",
              make: "HONDA",
              model: "CIVIC",
              row: "10",
              date: "2026-12-28",
              vin: VIN_A,
              stock: "J1",
            }),
          ]),
        ),
        htmlEntry(
          "upullitwa",
          `${origin}/inventory/ANY/ANY/?k=1&id=JJ65&view=table&pagenum=2`,
          pageHtml("JJ65", 2, 2, [
            tableRowHtml({
              year: "2013",
              make: "FORD",
              model: "FOCUS",
              row: "11",
              date: "2026-12-27",
              vin: VIN_B,
              stock: "J2",
            }),
          ]),
        ),
        htmlEntry(
          "upullitwa",
          `${origin}/inventory/ANY/ANY/?k=1&id=UU43&view=table&pagenum=1`,
          pageHtml("UU43", 1, 2, [
            tableRowHtml({
              year: "2014",
              make: "TOYOTA",
              model: "CAMRY",
              row: "20",
              date: "2026-12-28",
              vin: VIN_C,
              stock: "U1",
            }),
          ]),
        ),
        htmlEntry(
          "upullitwa",
          `${origin}/inventory/ANY/ANY/?k=1&id=UU43&view=table&pagenum=2`,
          pageHtml("UU43", 2, 2, [
            tableRowHtml({
              year: "2015",
              make: "SUBARU",
              model: "OUTBACK",
              row: "21",
              date: "2026-12-27",
              vin: VIN_D,
              stock: "U2",
            }),
          ]),
        ),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: chunkedSrc, recording }));
    expect(res.chunksExecuted).toBe(5);
    expect(res.requestsServed).toBe(5);
    expect(res.deferCount).toBe(0);
    expect(res.cursorExceededSoftLimit).toBe(false);
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.map((v) => v.vehicle.vin).sort()).toEqual(
      [VIN_A, VIN_B, VIN_C, VIN_D].sort(),
    );
  });
});

describe("createUrgPaginatedCardsSource PROCESSING suffix, LAND_ROVER escalation, and drift recovery", () => {
  const origin = "https://cards.test";

  const makeCardsSource = () =>
    createUrgPaginatedCardsSource({
      source: "pickapartva",
      origin,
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

  const c1b = cardHtml({
    stock: "PAP100005",
    year: "2013",
    mm: "NISSAN MAXIMA",
    vin: VIN_E,
    loc: "Fredericksburg",
    row: "103",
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

  test("escalates capped TT87 yard search to /inventory/LAND_ROVER/ANY/ and strips terminal PROCESSING date", async () => {
    const src = makeCardsSource();

    // Page 1: [c1, c1b] on 2026-12-20 (both TT87). Page 2: [c1b (repeat -> 1 tie slot), cProc (undated PROCESSING)].
    // Yard TT87 search is capped at 2 cards [c1, c1b] (0 hidden found) -> escalates to per-make!
    // LAND_ROVER search at /inventory/LAND_ROVER/ANY/?k=1&id=TT87&search=2026-12-20 finds cHidden (1/1)!
    const recording: RecordedRun = {
      source: "pickapartva",
      day: DAY,
      runId: "cards-land-rover-escalation",
      pages: [
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=1`,
          wrapCatalog(1, 2, [c1, c1b]),
        ),
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=2`,
          wrapCatalog(2, 2, [c1b, cProc]),
        ),
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=TT87&search=2026-12-20`,
          wrapSearch([c1, c1b]),
        ),
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=UU81&search=2026-12-20`,
          wrapSearch([], true),
        ),
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/LAND_ROVER/ANY/?k=1&id=TT87&search=2026-12-20`,
          wrapSearch([cHidden]),
        ),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: src, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(4);

    const landRover = res.vehicles.find((v) => v.vehicle.vin === VIN_C)?.vehicle;
    expect(landRover?.make).toBe("Land Rover");
    expect(landRover?.model).toBe("DISCOVERY");
    expect(landRover?.detailsUrl).toBe(
      `${origin}/inventory/LAND_ROVER/ANY/?k=1&id=TT87&search=2026-12-20#PAP100003`,
    );

    const proc = res.vehicles.find((v) => v.vehicle.vin === VIN_D)?.vehicle;
    expect(proc?.row).toBe("PROCESSING");
    expect(proc?.availableDate).toBeNull();
  });

  test("mid-crawl drift resets cursor cleanly so subsequent resume completes without stale tie state", async () => {
    const src = makeCardsSource();
    const partStore = createInMemoryPartStore();
    let phase: "drifted" | "stable" = "drifted";

    const http = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (phase === "drifted") {
        if (url.endsWith("pagenum=1")) {
          return new Response(wrapCatalog(1, 2, [c1, c2]), {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }

        if (url.endsWith("pagenum=2")) {
          return new Response(wrapCatalog(2, 2, [c2, cProc]), {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }

        // Mid-crawl shift: 2 hidden cards appear when catalog only had 1 repeated slot -> drift!
        if (url.includes("id=TT87&search=2026-12-20")) {
          return new Response(wrapSearch([cHidden, c1b]), {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
      } else {
        // Stable fresh catalog with no ties!
        if (url.endsWith("pagenum=1")) {
          return new Response(wrapCatalog(1, 2, [c1, c2]), {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }

        if (url.endsWith("pagenum=2")) {
          return new Response(wrapCatalog(2, 2, [cHidden, cProc]), {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
      }

      throw new Error(`Unexpected URL ${url}`);
    });

    const transports: TransportRegistry = {
      adapters: new Map<TransportAdapter["kind"], TransportAdapter>([["http", http]]),
    };

    const first = await Effect.runPromise(
      runEngineChunk({
        definition: src,
        day: DAY,
        runId: "drift-recovery-run",
        cursor: null,
        partStore,
        transports,
        now: () => Date.parse(`${DAY}T06:00:00.000Z`),
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(first)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(first)) return;
    expect(first.cursor).not.toBeNull();
    expect(first.outcomes.length).toBe(2);
    expect(first.outcomes.every((o) => VerifiedYardOutcomes.$is("KeptYard")(o))).toBe(true);

    // Resume using the returned cursor against the now-stable catalog:
    // must start cleanly from page 1 with zero stale tie state and accept both yards!
    phase = "stable";

    const resumed = await Effect.runPromise(
      runEngineChunk({
        definition: src,
        day: DAY,
        runId: "drift-recovery-run",
        cursor: first.cursor,
        partStore,
        transports,
        now: () => Date.parse(`${DAY}T06:05:00.000Z`),
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(resumed)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(resumed)) return;
    expect(resumed.outcomes.every((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o))).toBe(true);
  });

  test("holds on non-adjacent card repeat when unordered, cross-page VIN/stock identity conflict, reused VIN in tie recovery, and closing re-read drift", async () => {
    const src = makeCardsSource();

    const cOlder = cardHtml({
      stock: "PAP100010",
      year: "2012",
      mm: "NISSAN ALTIMA",
      vin: "1N4AL2AP8CC100010",
      loc: "Fredericksburg",
      row: "105",
      date: "2026-12-19",
    });

    const cOlder2 = cardHtml({
      stock: "PAP100011",
      year: "2012",
      mm: "NISSAN SENTRA",
      vin: "3N1AB6AP7CL100011",
      loc: "Stafford",
      row: "205",
      date: "2026-12-19",
    });

    // 1. Unordered crawl repeating c1 across non-adjacent pages (page 1 date 2026-12-20 -> page 2 date 2026-12-19 -> page 3 jumps back to 2026-12-20 with c1) must hold!
    const unorderedRepeatRec: RecordedRun = {
      source: "pickapartva",
      day: DAY,
      runId: "cards-unordered-repeat",
      pages: [
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=1`,
          wrapCatalog(1, 3, [c1, c2]),
        ),
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=2`,
          wrapCatalog(2, 3, [cOlder, cOlder2]),
        ),
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=3`,
          wrapCatalog(3, 3, [c1]),
        ),
      ],
    };

    const unorderedRes = await Effect.runPromise(
      replayRecordedRun({ definition: src, recording: unorderedRepeatRec }),
    );

    expect(ChunkRunOutcome.$is("Failed")(unorderedRes.finalOutcome)).toBe(true);

    // 2. Cross-page VIN identity conflict (same VIN with different model/year on page 2) must hold!
    const c1ConflictingVin = cardHtml({
      stock: "PAP100099",
      year: "2018",
      mm: "NISSAN SENTRA",
      vin: VIN_A,
      loc: "Fredericksburg",
      row: "109",
      date: "2026-12-19",
    });

    const vinConflictRec: RecordedRun = {
      source: "pickapartva",
      day: DAY,
      runId: "cards-cross-page-vin-conflict",
      pages: [
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=1`,
          wrapCatalog(1, 2, [c1, c2]),
        ),
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=2`,
          wrapCatalog(2, 2, [c1ConflictingVin]),
        ),
      ],
    };

    const vinConflictRes = await Effect.runPromise(
      replayRecordedRun({ definition: src, recording: vinConflictRec }),
    );

    expect(ChunkRunOutcome.$is("Failed")(vinConflictRes.finalOutcome)).toBe(true);

    // 3. Cross-page stock conflict (same stock PAP100001 with different VIN on page 2) must hold!
    const c1ConflictingStock = cardHtml({
      stock: "PAP100001",
      year: "2014",
      mm: "LAND ROVER RANGE ROVER",
      vin: VIN_C,
      loc: "Fredericksburg",
      row: "101",
      date: "2026-12-19",
    });

    const stockConflictRec: RecordedRun = {
      source: "pickapartva",
      day: DAY,
      runId: "cards-cross-page-stock-conflict",
      pages: [
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=1`,
          wrapCatalog(1, 2, [c1, c2]),
        ),
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=2`,
          wrapCatalog(2, 2, [c1ConflictingStock]),
        ),
      ],
    };

    const stockConflictRes = await Effect.runPromise(
      replayRecordedRun({ definition: src, recording: stockConflictRec }),
    );

    expect(ChunkRunOutcome.$is("Failed")(stockConflictRes.finalOutcome)).toBe(true);

    // 4. Tie recovery donor reusing VIN of a donor shown for that date under another stock must hold!
    const cReusedVin = cardHtml({
      stock: "PAP100088",
      year: "2014",
      mm: "LAND ROVER RANGE ROVER",
      vin: VIN_A,
      loc: "Fredericksburg",
      row: "101",
      date: "2026-12-20",
    });

    const reusedVinTieRec: RecordedRun = {
      source: "pickapartva",
      day: DAY,
      runId: "cards-reused-vin-tie",
      pages: [
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=1`,
          wrapCatalog(1, 2, [c1, c1b]),
        ),
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=2`,
          wrapCatalog(2, 2, [c1b, cProc]),
        ),
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=TT87&search=2026-12-20`,
          wrapSearch([c1, cReusedVin]),
        ),
      ],
    };

    const reusedVinRes = await Effect.runPromise(
      replayRecordedRun({ definition: src, recording: reusedVinTieRec }),
    );

    expect(ChunkRunOutcome.$is("Failed")(reusedVinRes.finalOutcome)).toBe(true);

    // 5. Closing re-read on pages 1, 2, and last page holds when page 2 drifts!
    const closingSrc = createUrgPaginatedCardsSource({
      source: "pickapartva",
      origin,
      limitsPreset: "default",
      closingAnchorReRead: true,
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
      makePattern: /^[A-Z0-9]+(?:[ -][A-Z0-9]+)*$/u,
      makeGroup: (m) => [m],
      searchUrl: (d, id, m) =>
        `${origin}/inventory/${m.replaceAll(" ", "_")}/ANY/?k=1&id=${id}&search=${d}`,
      verifyOwnerAndScope: (clean) => clean.includes(URG_NO_RESULTS_NOTICE),
      parseStock: (s) => (/^(?:PAP|STK)\d{6}$/u.test(s) ? s : null),
      parsePhoto: () => null,
      parseRow: (r) => urgOptionalText(r),
      isUsableText: (t) => t.trim().length > 0,
      fallbackMergedDetailsUrl: `${origin}/inventory/ANY/ANY/?k=1&id=ANY`,
    });

    const closingDriftRec: RecordedRun = {
      source: "pickapartva",
      day: DAY,
      runId: "cards-closing-drift",
      pages: [
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=1`,
          wrapCatalog(1, 2, [c1, c2]),
        ),
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=2`,
          wrapCatalog(2, 2, [cOlder, cOlder2]),
        ),
        // Closing re-read of page 1 matches, closing re-read of page 2 drifted!
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=1`,
          wrapCatalog(1, 2, [c1, c2]),
        ),
        htmlEntry(
          "pickapartva",
          `${origin}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=2`,
          wrapCatalog(2, 2, [cOlder, cProc]),
        ),
      ],
    };

    const closingDriftRes = await Effect.runPromise(
      replayRecordedRun({ definition: closingSrc, recording: closingDriftRec }),
    );

    expect(ChunkRunOutcome.$is("Failed")(closingDriftRes.finalOutcome)).toBe(true);
  });
});
