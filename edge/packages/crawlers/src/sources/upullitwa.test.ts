import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { VehicleResult, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { UPULLITWA_SOURCE } from "./upullitwa.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://go2upullit.com";
const DIR_URL = `${ORIGIN}/inventory/ANY/ANY/?k=1&id=ANY&view=table&pagenum=1`;

function makePage(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "upullitwa",
      day: DAY,
      runId: "upull-unit",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html" },
      },
    },
    bodyText,
  };
}

describe("UPULLITWA_SOURCE", () => {
  test("defines JJ65, UU43, UU44 yards, omits 10% cap, and maps vehicle fields accurately", () => {
    expect(UPULLITWA_SOURCE.source).toBe("upullitwa");
    expect(UPULLITWA_SOURCE.site.limits?.notReadMaxRatio).toBeUndefined();
    expect(UPULLITWA_SOURCE.yards.kind).toBe("static");

    if (UPULLITWA_SOURCE.yards.kind !== "static") return;
    expect(UPULLITWA_SOURCE.yards.yards.map((y) => y.code)).toEqual(["JJ65", "UU43", "UU44"]);
    const pasco = UPULLITWA_SOURCE.yards.yards[0];

    if (pasco === undefined) return;

    const ok = UPULLITWA_SOURCE.toVehicle(
      {
        yardCode: "JJ65",
        year: "2005",
        make: "CHEVROLET",
        model: "SILVERADO 2500 PICKUP",
        row: "3Y-01",
        date: "2026-10-27",
        vin: "1GCHK23245F831138",
        stock: "3B0925",
        freshSet: false,
        imageUrl: "https://da8h1v3w8q6n5.cloudfront.net/jj65/images/3B0925/3B0925_10.jpg",
        maxYear: 2027,
        detailsUrl: null,
      },
      pasco,
    );

    expect(VehicleResult.$is("Accepted")(ok)).toBe(true);

    if (VehicleResult.$is("Accepted")(ok)) {
      expect(ok.vehicle.availableDate).toBe("2026-10-27T00:00:00.000Z");
      expect(ok.vehicle.detailsUrl).toBe(
        `${ORIGIN}/inventory/ANY/ANY/?k=1&id=JJ65&view=table&search=1GCHK23245F831138`,
      );
      expect(ok.vehicle.state).toBe("Washington");
      expect(ok.vehicle.stateAbbr).toBe("WA");
    }

    const pre1900 = UPULLITWA_SOURCE.toVehicle(
      {
        yardCode: "JJ65",
        year: "1899",
        make: "FORD",
        model: "TEST",
        row: "1",
        date: "2026-10-27",
        vin: "1GCHK23245F831138",
        stock: "3B0925",
        freshSet: false,
        imageUrl: null,
        maxYear: 2027,
        detailsUrl: null,
      },
      pasco,
    );

    expect(VehicleResult.$is("Rejected")(pre1900)).toBe(true);
  });

  test("fails closed on wrong iisupullurgid or missing yard, and emits warning when unknown yard appears in selector", async () => {
    // 1. Wrong iisupullurgid fails closed.
    const badScopeRec: RecordedRun = {
      source: "upullitwa",
      day: DAY,
      runId: "upull-bad-scope",
      pages: [
        makePage(
          DIR_URL,
          `<html><head><script>var iisupullurgid = 'WRONG';</script></head><body><select class="upullsimpleLocation"><option value="ANY" selected>ANY</option><option value="JJ65">Pasco</option><option value="UU43">Yakima</option><option value="UU44">Kennewick</option></select></body></html>`,
        ),
      ],
    };

    const badScopeRes = await Effect.runPromise(
      replayRecordedRun({ definition: UPULLITWA_SOURCE, recording: badScopeRec }),
    );

    expect(ChunkRunOutcome.$is("Failed")(badScopeRes.finalOutcome)).toBe(true);

    // 2. Unknown yard UU45 in selector emits warning while crawling known yards.
    const makeHtml = (selected: string, idParam: string) =>
      `<html><head><script>var iisupullurgid = 'JJ65,UU44,UU43';</script></head><body>` +
      `<select class="upullsimpleLocation"><option value="ANY"${selected === "ANY" ? " selected" : ""}>ANY</option><option value="JJ65"${selected === "JJ65" ? " selected" : ""}>Pasco</option><option value="UU43"${selected === "UU43" ? " selected" : ""}>Yakima</option><option value="UU44"${selected === "UU44" ? " selected" : ""}>Kennewick</option><option value="UU45">NewYard</option></select>` +
      `<nav class="iis-upull-pagination-wrapper"><ul><li class="active"><a href="${ORIGIN}/inventory/ANY/ANY/?k=1&id=${idParam}&view=table&pagenum=1">1</a></li></ul></nav>` +
      `<table class="IISUpullTable"><thead><tr><th>Image</th><th>Year</th><th>Make</th><th>Model</th><th>Row</th><th>Date</th><th>Vin</th><th>Stock #</th><th>Fresh Set</th></tr></thead><tbody><tr><th></th><td>2005</td><td>CHEVROLET</td><td>SILVERADO</td><td>3Y-01</td><td>2026-10-27</td><td>1GCHK23245F831138</td><td>3B0925</td><td></td></tr></tbody></table></body></html>`;

    const unknownYardRec: RecordedRun = {
      source: "upullitwa",
      day: DAY,
      runId: "upull-unknown-yard",
      pages: [
        makePage(DIR_URL, makeHtml("ANY", "ANY")),
        makePage(
          `${ORIGIN}/inventory/ANY/ANY/?k=1&id=JJ65&view=table&pagenum=1`,
          makeHtml("JJ65", "JJ65"),
        ),
        makePage(
          `${ORIGIN}/inventory/ANY/ANY/?k=1&id=UU43&view=table&pagenum=1`,
          makeHtml("UU43", "UU43"),
        ),
        makePage(
          `${ORIGIN}/inventory/ANY/ANY/?k=1&id=UU44&view=table&pagenum=1`,
          makeHtml("UU44", "UU44"),
        ),
      ],
    };

    const warnRes = await Effect.runPromise(
      replayRecordedRun({ definition: UPULLITWA_SOURCE, recording: unknownYardRec }),
    );

    expect(warnRes.warnings.some((w) => w.includes('unknown yard "UU45"'))).toBe(true);
  });

  test("warns and continues known yards when a 4th yard appears in iisupullurgid, and fails closed if a known ID is dropped", async () => {
    const makeRows = (prefix: string) =>
      Array.from(
        { length: 500 },
        (_, i) =>
          `<tr><th></th><td>2005</td><td>CHEVROLET</td><td>SILVERADO</td><td>3Y-01</td><td>2026-10-27</td><td>1GCHK23245F${prefix}${String(i).padStart(4, "0")}</td><td>${prefix}${String(i).padStart(4, "0")}</td><td></td></tr>`,
      ).join("");

    const makeHtml = (urgId: string, selected: string, idParam: string, prefix: string) =>
      `<html><head><script>var iisupullurgid = '${urgId}';</script></head><body>` +
      `<select class="upullsimpleLocation"><option value="ANY"${selected === "ANY" ? " selected" : ""}>ANY</option><option value="JJ65"${selected === "JJ65" ? " selected" : ""}>Pasco</option><option value="UU43"${selected === "UU43" ? " selected" : ""}>Yakima</option><option value="UU44"${selected === "UU44" ? " selected" : ""}>Kennewick</option><option value="UU45">NewYard</option></select>` +
      `<nav class="iis-upull-pagination-wrapper"><ul><li class="active"><a href="${ORIGIN}/inventory/ANY/ANY/?k=1&id=${idParam}&view=table&pagenum=1">1</a></li></ul></nav>` +
      `<table class="IISUpullTable"><thead><tr><th>Image</th><th>Year</th><th>Make</th><th>Model</th><th>Row</th><th>Date</th><th>Vin</th><th>Stock #</th><th>Fresh Set</th></tr></thead><tbody>${makeRows(prefix)}</tbody></table></body></html>`;

    // 1. Adding a 4th yard (UU45) to iisupullurgid (and even reordered IDs) must warn and accept all 3 known yards.
    const fourthYardRec: RecordedRun = {
      source: "upullitwa",
      day: DAY,
      runId: "upull-fourth-yard-scope",
      pages: [
        makePage(DIR_URL, makeHtml("JJ65,UU43,UU44,UU45", "ANY", "ANY", "10")),
        makePage(
          `${ORIGIN}/inventory/ANY/ANY/?k=1&id=JJ65&view=table&pagenum=1`,
          makeHtml("JJ65,UU43,UU44,UU45", "JJ65", "JJ65", "11"),
        ),
        makePage(
          `${ORIGIN}/inventory/ANY/ANY/?k=1&id=UU43&view=table&pagenum=1`,
          makeHtml("JJ65,UU43,UU44,UU45", "UU43", "UU43", "12"),
        ),
        makePage(
          `${ORIGIN}/inventory/ANY/ANY/?k=1&id=UU44&view=table&pagenum=1`,
          makeHtml("JJ65,UU43,UU44,UU45", "UU44", "UU44", "13"),
        ),
      ],
    };

    const fourthRes = await Effect.runPromise(
      replayRecordedRun({ definition: UPULLITWA_SOURCE, recording: fourthYardRec }),
    );

    expect(fourthRes.requestsServed).toBe(4);
    expect(ChunkRunOutcome.$is("Complete")(fourthRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(fourthRes.finalOutcome)) {
      expect(fourthRes.finalOutcome.outcomes.length).toBe(3);
      expect(
        fourthRes.finalOutcome.outcomes.every((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(true);
    }

    expect(fourthRes.vehicles.length).toBe(1500);
    expect(fourthRes.warnings.some((w) => w.includes('unknown yard "UU45"'))).toBe(true);

    // 2. Dropping a known yard ID (UU44) from iisupullurgid must fail closed.
    const droppedKnownRec: RecordedRun = {
      source: "upullitwa",
      day: DAY,
      runId: "upull-dropped-known",
      pages: [makePage(DIR_URL, makeHtml("JJ65,UU43,UU45", "ANY", "ANY", "14"))],
    };

    const droppedRes = await Effect.runPromise(
      replayRecordedRun({ definition: UPULLITWA_SOURCE, recording: droppedKnownRec }),
    );

    expect(ChunkRunOutcome.$is("Failed")(droppedRes.finalOutcome)).toBe(true);
  });
});
