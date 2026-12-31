import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type {
  CensusVehicle,
  IngestionDay,
  PriorRunSnapshot,
  SourceDefinition,
} from "../engine/public.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import { createHttpTransportAdapter } from "../engine/transport.ts";
import {
  createInMemoryPartStore,
  replayRecordedRun,
  type RecordedPageEntry,
  type RecordedRun,
} from "../testing/replay.ts";
import {
  ACEPICKAPART_INVENTORY_URL,
  ACEPICKAPART_SOURCE,
  ACEPICKAPART_YARD,
  acepickapartImageUrl,
  acepickapartMakeUrl,
  parseAcepickapartMakeTable,
  parseAcepickapartMakes,
  type AcepickapartRowType,
  type AcepickapartStateType,
} from "./acepickapart.ts";

const DAY: IngestionDay = "2026-12-30";
const AJAX_ORIGIN = "https://acepickapart.com/wp-content/themes/jupiter/ajax.php";

const TEST_SOURCE: SourceDefinition<AcepickapartRowType, AcepickapartStateType> = {
  ...ACEPICKAPART_SOURCE,
  yards: {
    kind: "static",
    yards:
      ACEPICKAPART_SOURCE.yards.kind === "static"
        ? ACEPICKAPART_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 }))
        : [],
  },
};

interface SyntheticRow {
  readonly stockNumber: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly color?: string;
  readonly engine?: string;
  readonly transmission?: string;
  readonly row?: string | null;
  readonly availableDate?: string;
  readonly image?: boolean;
  readonly inYard?: boolean;
}

function makeTableRowHtml(row: SyntheticRow): string {
  const stock = row.stockNumber;

  const img =
    row.image === false
      ? ""
      : `<div class="mobile-inline"><a href="#"><img class="RowImage" data-image="../ProductFolders/${stock}/${stock}A.jpg" src="../ProductFolders/${stock}/${stock}A.jpg"></a></div>`;

  const [y, m, d] = (row.availableDate ?? "2026-12-20").split("-");
  const usDate = `${Number(m)}/${Number(d)}/${y}`;
  const rowCell = row.inYard === false ? "NOT IN" : (row.row ?? "127");

  return `<tr><td>${img}</td><td>${row.year}</td><td>${row.make}</td><td>${row.model}</td><td>${row.color ?? "BLACK"}</td><td>GREY</td><td>${row.engine ?? "4 CYL-2.0"}</td><td>${row.transmission ?? "AUTO"}</td><td>${stock}</td><td>${rowCell}</td><td>${usDate}</td></tr>`;
}

function makeTableHtml(rows: readonly SyntheticRow[]): string {
  return `<table class="table table-condensed table-hover">
    <tr class="head-tr">
      <td class="head-td" width="150">Image</td>
      <td class="head-td"> Year</td>
      <td class="head-td"> Make</td>
      <td class="head-td"> Model</td>
      <td class="head-td"> Exterior</td>
      <td class="head-td"> Interior</td>
      <td class="head-td"> Engine</td>
      <td class="head-td"> Trans</td>
      <td class="head-td"> Stock #</td>
      <td class="head-td"> Row</td>
      <td class="head-td"> Date In Yard</td>
    </tr>
    ${rows.map(makeTableRowHtml).join("\n")}
  </table>`;
}

function makeMakesHtml(makes: readonly string[]): string {
  const options = ['<option value="">- Select Make -</option>']
    .concat(makes.map((m) => `<option value="${m}">${m}</option>`))
    .join("");

  return `<!doctype html><html><body><select id="search_make">${options}</select></body></html>`;
}

function makesPageEntry(makesHtml: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "acepickapart",
      day: DAY,
      runId: "acepickapart-unit",
      request: { method: "GET", url: ACEPICKAPART_INVENTORY_URL, requestBody: null },
      response: {
        status: 200,
        finalUrl: ACEPICKAPART_INVENTORY_URL,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText: makesHtml,
  };
}

function makeTableEntry(make: string, tableHtml: string): RecordedPageEntry {
  const url = acepickapartMakeUrl(make);

  return {
    envelope: {
      version: 1,
      source: "acepickapart",
      day: DAY,
      runId: "acepickapart-unit",
      request: { method: "POST", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText: tableHtml,
  };
}

function makeRecording(makes: readonly string[], tables: ReadonlyMap<string, string>): RecordedRun {
  const pages: RecordedPageEntry[] = [makesPageEntry(makeMakesHtml(makes))];

  for (const make of makes) {
    pages.push(makeTableEntry(make, tables.get(make) ?? makeTableHtml([])));
  }

  return { source: "acepickapart", day: DAY, runId: "acepickapart-unit", pages };
}

describe("Ace Pick-A-Part unified source metadata", () => {
  test("declares exact yard metadata, static roster, and vin-or-yard-id identity", () => {
    expect(ACEPICKAPART_SOURCE.source).toBe("acepickapart");
    expect(ACEPICKAPART_SOURCE.identityMode).toBe("vin-or-yard-id");
    expect(ACEPICKAPART_SOURCE.site.userAgentProfile).toBe("bot");
    expect(ACEPICKAPART_SOURCE.site.pacing).toBe("end-to-start");
    expect(ACEPICKAPART_SOURCE.site.limits?.spacingMs?.value).toBe(350);
    expect(ACEPICKAPART_SOURCE.yards.kind).toBe("static");

    if (ACEPICKAPART_SOURCE.yards.kind === "static") {
      expect(ACEPICKAPART_SOURCE.yards.yards).toHaveLength(1);
      const yard = ACEPICKAPART_SOURCE.yards.yards[0];
      expect(yard).toMatchObject({
        code: "jacksonville",
        name: "Ace Pick-A-Part",
        operator: "Ace Pick-A-Part",
        address: "9152 N. Main Street",
        city: "Jacksonville",
        state: "FL",
        stateName: "Florida",
        postalCode: "32218",
        lat: 30.406598,
        lng: -81.650088,
        phone: "904-765-5507",
        websiteUrl: "https://acepickapart.com/",
        service: { kind: "self_service" },
        initialMinimumCount: 724,
      });
    }

    const started = ACEPICKAPART_SOURCE.start();
    expect(started.pages).toHaveLength(1);
    expect(started.pages[0]).toMatchObject({
      key: "ace:makes",
      kind: "directory",
      url: ACEPICKAPART_INVENTORY_URL,
      expectedMime: "text/html",
    });
  });

  test("normalizes make URL and locks down image URL host, path, and extension", () => {
    expect(acepickapartMakeUrl("LAND ROVER")).toBe(
      `${AJAX_ORIGIN}?inner_search=true&make=LAND%20ROVER`,
    );
    expect(acepickapartMakeUrl("FORD")).toBe(`${AJAX_ORIGIN}?inner_search=true&make=FORD`);
    expect(() => acepickapartMakeUrl("")).toThrow(/cannot be empty/i);

    expect(acepickapartImageUrl("../ProductFolders/F31456/F31456A.jpg")).toBe(
      "https://acepickapart.com/ProductFolders/F31456/F31456A.jpg",
    );
    expect(acepickapartImageUrl("https://www.acepickapart.com/ProductFolders/F1/a.JPG?v=1")).toBe(
      "https://acepickapart.com/ProductFolders/F1/a.JPG",
    );
    expect(acepickapartImageUrl("https://evil.example/ProductFolders/a/b.jpg")).toBeNull();
    expect(acepickapartImageUrl("../wp-content/uploads/logo.png")).toBeNull();
    expect(acepickapartImageUrl("../ProductFolders/F1/script.php")).toBeNull();
    expect(acepickapartImageUrl("")).toBeNull();
  });
});

describe("Ace Pick-A-Part parser", () => {
  test("parses select makes, rejects truncated page, missing select, and short make list", () => {
    const makes = parseAcepickapartMakes(
      makeMakesHtml(
        ["ACURA", "FORD", "HONDA", "TOYOTA", "SUBARU", "LAND ROVER", "MERCEDES-BENZ"].concat(
          Array.from({ length: 20 }, (_, i) => `M${i}`),
        ),
      ),
    );

    expect(makes.length).toBeGreaterThanOrEqual(25);
    expect(makes).toContain("FORD");
    expect(makes).toContain("LAND ROVER");

    expect(() => parseAcepickapartMakes("<html><body>no close")).toThrow(/truncated/i);
    expect(() =>
      parseAcepickapartMakes("<html><body><select id='other'></select></body></html>"),
    ).toThrow(/search_make/i);
    expect(() => parseAcepickapartMakes(makeMakesHtml(["ONE", "TWO"]))).toThrow(/at least 25/i);
  });

  test("parses tables, excludes NOT IN rows, and fails closed on empty tables, bad headers, cell count, or mismatched make", () => {
    const parsed = parseAcepickapartMakeTable(
      makeTableHtml([
        { stockNumber: "F100", year: 2015, make: "FORD", model: "FUSION" },
        { stockNumber: "F101", year: 2018, make: "FORD", model: "FOCUS", inYard: false },
      ]),
      "FORD",
    );

    expect(parsed.rows).toHaveLength(1);
    expect(parsed.excluded).toBe(1);
    expect(parsed.rows[0]?.stockNumber).toBe("F100");
    expect(parsed.rows[0]?.imageUrl).toBe("https://acepickapart.com/ProductFolders/F100/F100A.jpg");

    expect(() => parseAcepickapartMakeTable("<div>no table</div>", "FORD")).toThrow(
      /missing complete/i,
    );
    expect(() =>
      parseAcepickapartMakeTable("<table><tr><td>Wrong</td></tr></table>", "FORD"),
    ).toThrow(/header mismatch/i);
    expect(() => parseAcepickapartMakeTable(makeTableHtml([]), "FORD")).toThrow(/0 rows/i);
    expect(() =>
      parseAcepickapartMakeTable(
        makeTableHtml([{ stockNumber: "F1", year: 2015, make: "CHEVROLET", model: "MALIBU" }]),
        "FORD",
      ),
    ).toThrow(/mismatched make/i);
    expect(() =>
      parseAcepickapartMakeTable(
        makeTableHtml([{ stockNumber: "F1", year: 2015, make: "FORD", model: "F", row: "SOLD" }]),
        "FORD",
      ),
    ).toThrow(/unrecognized Row/i);
  });
});

// The parseAcepickapartMakes guard requires at least 25 options, so engine
// replays supply a realistic 25-make dropdown with empty tables for fillers.
const FILLER_MAKES = Array.from({ length: 24 }, (_, i) => `MAKE_${i + 1}`);

function buildTablesWithFillers(primary: Readonly<Record<string, string>>) {
  const tables = new Map<string, string>(Object.entries(primary));

  for (const filler of FILLER_MAKES) {
    const stockPrefix = filler.replace(/[^A-Z0-9]/gu, "");

    tables.set(
      filler,
      makeTableHtml([
        {
          stockNumber: `${stockPrefix}001`,
          year: 2015,
          make: filler,
          model: "FILLER",
        },
      ]),
    );
  }

  return tables;
}

describe("Ace Pick-A-Part engine run replay", () => {
  test("happy path emits per-make cars, mints ~nv1 synthetic keys including pre-1981 classics, and preserves fields and photo", async () => {
    const makes = ["FORD", "HONDA", ...FILLER_MAKES];

    const tables = buildTablesWithFillers({
      FORD: makeTableHtml([
        { stockNumber: "F100", year: 2015, make: "FORD", model: "FUSION", color: "WHITE" },
        { stockNumber: "F101", year: 2018, make: "FORD", model: "FOCUS", inYard: false },
        { stockNumber: "F25998", year: 1977, make: "FORD", model: "PINTO", color: "GREY" },
      ]),
      HONDA: makeTableHtml([
        { stockNumber: "H200", year: 2010, make: "HONDA", model: "CIVIC", color: "DARK BLUE" },
      ]),
    });

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording: makeRecording(makes, tables),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    const vehicles = res.vehicles.map((e) => e.vehicle);
    expect(vehicles.length).toBe(3 + FILLER_MAKES.length);

    const byStock = new Map(vehicles.map((v) => [v.stockNumber ?? "", v]));
    const ford = byStock.get("F100");
    const pinto = byStock.get("F25998");
    const honda = byStock.get("H200");

    expect(ford?.vin).toBe("~nv1:acepickapart:jacksonville:F100:g1");
    expect(VehicleKey.isSynthetic(ford?.vin ?? "")).toBe(true);
    expect(ford?.year).toBe(2015);
    expect(ford?.make).toBe("Ford");
    expect(ford?.model).toBe("FUSION");
    expect(ford?.color).toBe("White");
    expect(ford?.imageUrl).toBe("https://acepickapart.com/ProductFolders/F100/F100A.jpg");
    expect(ford?.availableDate).toBe("2026-12-20");
    expect(ford?.locationCode).toBe("jacksonville");
    expect(ford?.stateAbbr).toBe("FL");

    // Pre-1981 cars must still mint ~nv1 keys instead of accepting 6-char stock numbers as classic VINs.
    expect(pinto?.vin).toBe("~nv1:acepickapart:jacksonville:F25998:g1");
    expect(VehicleKey.isSynthetic(pinto?.vin ?? "")).toBe(true);
    expect(pinto?.year).toBe(1977);
    expect(pinto?.color).toBe("Grey");

    expect(honda?.vin).toBe("~nv1:acepickapart:jacksonville:H200:g1");
    expect(honda?.color).toBe("Dark Blue");

    expect(vehicles.some((v) => v.stockNumber === "F101")).toBe(false);
  });

  test("3-way priors: with-prior keeps same cars, synthetic departed car is removed, empty-prior cold start matches baseline", async () => {
    const makes = ["FORD", ...FILLER_MAKES];

    const rows = Array.from({ length: 6 }, (_, i) => ({
      stockNumber: `F${1000 + i}`,
      year: 2015,
      make: "FORD",
      model: "FUSION",
      color: "WHITE",
    }));

    const tables = buildTablesWithFillers({ FORD: makeTableHtml(rows) });

    const baseline = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording: makeRecording(makes, tables),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(baseline.finalOutcome)).toBe(true);
    const liveVehicles = baseline.vehicles.map((e) => e.vehicle);
    expect(liveVehicles.length).toBe(6 + FILLER_MAKES.length);

    const firstVehicle = liveVehicles[0];

    if (firstVehicle === undefined) throw new Error("Expected baseline vehicle.");

    const departedCar: CensusVehicle = {
      ...firstVehicle,
      vin: "~nv1:acepickapart:jacksonville:FGONE:g1",
      stockNumber: "FGONE",
    };

    const withPrior: PriorRunSnapshot = {
      priorCountsByYard: new Map([["jacksonville", liveVehicles.length]]),
      priorVehiclesByYard: new Map([["jacksonville", liveVehicles]]),
    };

    const withDeparted: PriorRunSnapshot = {
      priorCountsByYard: new Map([["jacksonville", liveVehicles.length + 1]]),
      priorVehiclesByYard: new Map([["jacksonville", [...liveVehicles, departedCar]]]),
    };

    for (const priorState of [withPrior, withDeparted]) {
      const res = await Effect.runPromise(
        replayRecordedRun({
          definition: TEST_SOURCE,
          recording: makeRecording(makes, tables),
          priorState,
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

      const vehicles = res.vehicles.map((e) => e.vehicle);

      expect(vehicles.length).toBe(6 + FILLER_MAKES.length);
      expect(vehicles.some((v) => v.stockNumber === "FGONE")).toBe(false);

      const stockNumbers = new Set(vehicles.map((v) => v.stockNumber));

      for (const live of liveVehicles) {
        expect(stockNumbers.has(live.stockNumber)).toBe(true);
      }

      if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
        const yardOutcome = res.finalOutcome.outcomes[0];

        if (yardOutcome && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome)) {
          expect(yardOutcome.observedCount).toBe(6 + FILLER_MAKES.length);
        }
      }
    }
  });

  test("sends exact legacy bot User-Agent, omits referer on make POSTs, and paces 350ms end-to-start", async () => {
    const makes = ["FORD", ...FILLER_MAKES];

    const tables = buildTablesWithFillers({
      FORD: makeTableHtml([
        { stockNumber: "F100", year: 2015, make: "FORD", model: "FUSION", color: "WHITE" },
      ]),
    });

    const decodeHeaders = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

    const captured: {
      readonly method: string;
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
    }[] = [];

    const sleeps: number[] = [];
    let clock = 1_000_000;

    const http = createHttpTransportAdapter(async (input, init) => {
      const url = input instanceof URL ? input.href : input;
      const headers = decodeHeaders(init?.headers);
      captured.push({ method: init?.method ?? "GET", url, headers });
      clock += 120;

      if (url === ACEPICKAPART_INVENTORY_URL) {
        return new Response(makeMakesHtml(makes), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      const makeParam = new URL(url).searchParams.get("make") ?? "";
      const body = tables.get(makeParam);

      if (body === undefined) {
        throw new Error(`Unexpected make request URL: ${url}`);
      }

      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition: TEST_SOURCE,
        day: DAY,
        runId: "headers-and-pacing-check",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", http]]) },
        now: () => clock,
        sleep: (ms) =>
          Effect.sync(() => {
            sleeps.push(ms);
            clock += ms;
          }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(outcome)).toBe(true);
    expect(captured).toHaveLength(1 + makes.length);
    // Each fetch advances the clock by 120ms; end-to-start pacing still sleeps the full 350ms gap.
    expect(sleeps).toHaveLength(makes.length);
    expect(sleeps.every((ms) => ms === 350)).toBe(true);

    const [makesReq, ...makeReqs] = captured;
    expect(makesReq?.method).toBe("GET");
    expect(makesReq?.url).toBe(ACEPICKAPART_INVENTORY_URL);
    expect(makesReq?.headers["user-agent"]).toBe("JunkyardIndex/1.0");
    expect(makesReq?.headers.referer).toBeUndefined();

    expect(makeReqs).toHaveLength(makes.length);

    for (const req of makeReqs) {
      expect(req.method).toBe("POST");
      expect(req.headers["user-agent"]).toBe("JunkyardIndex/1.0");
      expect(req.headers.accept).toBe("text/html,application/xhtml+xml;q=0.9,*/*;q=0.8");
      expect(req.headers["accept-language"]).toBe("en-US,en;q=0.9");
      expect(req.headers["cache-control"]).toBe("no-cache");
      expect(req.headers.referer).toBeUndefined();
      expect(Object.keys(req.headers).some((k) => k.toLowerCase() === "referer")).toBe(false);
    }
  });

  test("yard metadata is directly reachable for yard-page wiring", () => {
    expect(ACEPICKAPART_YARD.code).toBe("jacksonville");
    expect(ACEPICKAPART_YARD.lat).toBe(30.406598);
    expect(ACEPICKAPART_YARD.lng).toBe(-81.650088);
  });
});
