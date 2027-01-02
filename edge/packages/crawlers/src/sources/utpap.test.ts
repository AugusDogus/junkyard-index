import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { createInMemoryPhotoMirror } from "../engine/photo-mirror.ts";
import { documentedOverride, type CensusVehicle, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { UTPAP_SOURCE, utpapPhotoUrl } from "./utpap.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://utpap.com";

const JPEG_OGDEN = new Uint8Array([
  0xff,
  0xd8,
  0xff,
  0xe0,
  0x00,
  0x10,
  0x4a,
  0x46,
  0x49,
  0x46,
  0x11,
  ...new Uint8Array(115),
  0xff,
  0xd9,
]);

const JPEG_OREM = new Uint8Array([
  0xff,
  0xd8,
  0xff,
  0xe0,
  0x00,
  0x10,
  0x4a,
  0x46,
  0x49,
  0x46,
  0x22,
  ...new Uint8Array(115),
  0xff,
  0xd9,
]);

const HASH_OGDEN = createHash("sha256").update(JPEG_OGDEN).digest("hex");
const HASH_OREM = createHash("sha256").update(JPEG_OREM).digest("hex");

interface FixtureXmlAsset {
  readonly code: "1064" | "1065";
  readonly stock: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly row: string;
  readonly date: string;
  readonly color: string;
  readonly vin: string;
  readonly photoSrc?: string | null;
}

function ownerHtml(code: "1064" | "1065", broken = false): string {
  if (code === "1064") {
    return broken
      ? "<html><body>Moved somewhere else</body></html>"
      : `<html><body>Utah Pic-A-Part 555 W. 17th Street Ogden, UT 84404 801-612-6446 <a href="${ORIGIN}/ogden-inventory/">Inv</a> <a href="${ORIGIN}/search-inventory_ogden.php">Search</a></body></html>`;
  }

  return broken
    ? "<html><body>Moved somewhere else</body></html>"
    : `<html><body>Utah Pic-A-Part 255 S. Geneva Road Orem, UT 84058 801-756-5878 <a href="${ORIGIN}/orem-inventory/">Inv</a> <a href="${ORIGIN}/search-inventory_orem.php">Search</a></body></html>`;
}

function premiumHtml(code: "1064" | "1065"): string {
  const name = code === "1064" ? "Ogden" : "Orem";

  return `<html><body><iframe src="${ORIGIN}/invupdPremium${name}.html"></iframe></body></html>`;
}

function scriptHtml(code: "1064" | "1065"): string {
  return `<html><body><script>fetch('${code}_inventory.xml')</script></body></html>`;
}

function renderXml(assets: readonly FixtureXmlAsset[]): string {
  const blocks = assets
    .map((a) => {
      const city = a.code === "1064" ? "OGDEN" : "OREM";

      return `<ASSET>
        <S3CLIENTID>${a.code}</S3CLIENTID>
        <YARD_NAME>UTAH PIC-A-PART ${city}</YARD_NAME>
        <YARD_CITY>${city}</YARD_CITY>
        <YARD_STATE>UT</YARD_STATE>
        <STOCKNUMBER>${a.stock}</STOCKNUMBER>
        <iSTATUS>0</iSTATUS>
        <LOCATION>YARD</LOCATION>
        <iYEAR>${a.year}</iYEAR>
        <MAKE>${a.make}</MAKE>
        <MODEL>${a.model}</MODEL>
        <VEHICLE_ROW>${a.row}</VEHICLE_ROW>
        <YARD_DATE>${a.date}</YARD_DATE>
        <COLOR>${a.color}</COLOR>
        <VIN>${a.vin}</VIN>
        <REFERENCE/>
      </ASSET>`;
    })
    .join("");

  return `<?xml version="1.0" standalone="yes"?><INVENTORY>${blocks}</INVENTORY>`;
}

function renderMakeSelect(makes: readonly string[]): string {
  const opts = makes.map((m) => `<option value="${m}">${m}</option>`).join("");

  return `<html><body><select id="makeSelect">${opts}</select></body></html>`;
}

function renderMakeTable(assets: readonly FixtureXmlAsset[]): string {
  const rows = assets
    .map((a) => {
      const [y = "", mo = "", d = ""] = a.date.slice(0, 10).split("-");
      const phpDate = `${mo}.${d}.${y.slice(2)}`;

      const img =
        a.photoSrc !== undefined && a.photoSrc !== null ? `<img src="${a.photoSrc}" />` : "";

      return `<tr><td>${a.year}</td><td>${a.make}</td><td>${a.model}</td><td>${a.stock}</td><td>2.0L</td><td>${a.row}</td><td>${phpDate}</td><td>${img}</td></tr>`;
    })
    .join("");

  return `<html><body><table id="cars-table"><tr><th>Year</th><th>Make</th><th>Model</th><th>Stock#</th><th>Engine</th><th>Vehicle Row</th><th>Date Set</th><th>Image</th></tr>${rows}</table></body></html>`;
}

function testSourceWithLowFloors(maxPagesPerChunk = 50) {
  const base = UTPAP_SOURCE;
  const staticYards = base.yards.kind === "static" ? base.yards.yards : [];

  return {
    ...base,
    yards: {
      kind: "static" as const,
      yards: staticYards.map((y) => ({ ...y, initialMinimumCount: 1 })),
    },
    site: {
      ...base.site,
      limits: {
        ...base.site.limits,
        spacingMs: documentedOverride(0, "Zero spacing for fast deterministic unit tests."),
        maxPagesPerChunk: documentedOverride(
          maxPagesPerChunk,
          "Controlled chunk size for deterministic chunk-resume unit test.",
        ),
      },
    },
  };
}

function makePage(
  url: string,
  bodyText: string,
  contentType = "text/html; charset=UTF-8",
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "utpap",
      day: DAY,
      runId: "utpap-unit",
      request: { method: "GET", url, requestBody: null },
      response: { status: 200, finalUrl: url, headers: { "content-type": contentType } },
    },
    bodyText,
  };
}

describe("UTPAP_SOURCE", () => {
  test("validates stock-scoped Utah photo URLs and rejects foreign or mismatched paths", () => {
    expect(utpapPhotoUrl("/Ogden-inventory-photos/A035669.jpeg", "1064", "A035669")).toBe(
      `${ORIGIN}/Ogden-inventory-photos/A035669.jpeg`,
    );
    expect(utpapPhotoUrl("/Ogden-inventory-photos/A999999.jpeg", "1064", "A035669")).toBeNull();
    expect(
      utpapPhotoUrl("https://evil.example/Ogden-inventory-photos/A035669.jpeg", "1064", "A035669"),
    ).toBeNull();
  });

  test("mirrors photos, falls back photoless on oversized (>4 MB) and 404 images, resumes across chunks, and preserves exact UA", async () => {
    const ogdenOk: FixtureXmlAsset = {
      code: "1064",
      stock: "A035001",
      year: "2012",
      make: "FORD",
      model: "FOCUS",
      row: "14",
      date: "2026-12-20T10:15:00.000",
      color: "RED",
      vin: "1FAHP3F24CL123456",
      photoSrc: "/Ogden-inventory-photos/A035001.jpeg",
    };

    const ogdenExtras: FixtureXmlAsset[] = Array.from({ length: 8 }, (_, i) => ({
      code: "1064",
      stock: `A03501${i}`,
      year: String(2010 + (i % 6)),
      make: "FORD",
      model: "FUSION",
      row: String(15 + i),
      date: "2026-12-20T10:15:00.000",
      color: "WHITE",
      vin: `3FA6P0H7${i}DR12345${i}`,
      photoSrc: null,
    }));

    const ogdenOversized: FixtureXmlAsset = {
      code: "1064",
      stock: "A035669",
      year: "1994",
      make: "DODGE",
      model: "DAKOTA",
      row: "7",
      date: "2026-12-19T08:00:00.000",
      color: "BLACK",
      vin: "1B7GG23Y5RS528822",
      photoSrc: "/Ogden-inventory-photos/A035669.jpeg",
    };

    const ogdenBlankMake: FixtureXmlAsset = {
      code: "1064",
      stock: "A039444",
      year: "1992",
      make: "",
      model: "",
      row: "2",
      date: "2026-12-03T15:10:35.900",
      color: "",
      vin: "JYA4DUC04NA013260",
    };

    const oremOk: FixtureXmlAsset = {
      code: "1065",
      stock: "K040001",
      year: "2015",
      make: "HONDA",
      model: "CIVIC",
      row: "3",
      date: "2026-12-21T12:00:00.000",
      color: "SILVER",
      vin: "2HGFB2F59FH123456",
      photoSrc: "/Orem-inventory-photos/K040001.jpeg",
    };

    const orem404: FixtureXmlAsset = {
      code: "1065",
      stock: "K040002",
      year: "2016",
      make: "HONDA",
      model: "ACCORD",
      row: "4",
      date: "2026-12-22T12:00:00.000",
      color: "BLUE",
      vin: "1HGCR2F32GA123457",
      photoSrc: "/Orem-inventory-photos/K040002.jpeg",
    };

    const pages: RecordedPageEntry[] = [
      makePage(`${ORIGIN}/ogden-inventory/`, ownerHtml("1064")),
      makePage(`${ORIGIN}/ogden-premium-inventory/`, premiumHtml("1064")),
      makePage(`${ORIGIN}/invupdPremiumOgden.html`, scriptHtml("1064")),
      makePage(
        `${ORIGIN}/1064_inventory.xml`,
        renderXml([ogdenOk, ...ogdenExtras, ogdenOversized, ogdenBlankMake]),
        "text/xml; charset=utf-8",
      ),
      makePage(`${ORIGIN}/search-inventory_ogden.php`, renderMakeSelect(["", "DODGE", "FORD"])),
      makePage(
        `${ORIGIN}/search-inventory_ogden.php?make=DODGE&model=`,
        renderMakeTable([ogdenOversized]),
      ),
      makePage(
        `${ORIGIN}/search-inventory_ogden.php?make=FORD&model=`,
        renderMakeTable([ogdenOk, ...ogdenExtras]),
      ),
      makePage(`${ORIGIN}/orem-inventory/`, ownerHtml("1065")),
      makePage(`${ORIGIN}/orem-premium-inventory/`, premiumHtml("1065")),
      makePage(`${ORIGIN}/invupdPremiumOrem.html`, scriptHtml("1065")),
      makePage(
        `${ORIGIN}/1065_inventory.xml`,
        renderXml([oremOk, orem404]),
        "text/xml; charset=utf-8",
      ),
      makePage(`${ORIGIN}/search-inventory_orem.php`, renderMakeSelect(["HONDA"])),
      makePage(
        `${ORIGIN}/search-inventory_orem.php?make=HONDA&model=`,
        renderMakeTable([oremOk, orem404]),
      ),
    ];

    const htmlUserAgents = new Set<string>();
    const photoUserAgents = new Set<string>();
    const photoDownloads: string[] = [];

    const mirror = createInMemoryPhotoMirror({
      fetchImpl: async (input, init) => {
        const url = input instanceof URL ? input.href : input;
        photoUserAgents.add(new Headers(init?.headers).get("user-agent") ?? "");
        photoDownloads.push(url);

        if (url === `${ORIGIN}/Ogden-inventory-photos/A035001.jpeg`) {
          return new Response(JPEG_OGDEN, {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        }

        if (url === `${ORIGIN}/Ogden-inventory-photos/A035669.jpeg`) {
          return new Response(null, {
            status: 200,
            headers: { "content-type": "image/jpeg", "content-length": "6437791" },
          });
        }

        if (url === `${ORIGIN}/Orem-inventory-photos/K040001.jpeg`) {
          return new Response(JPEG_OREM, {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        }

        if (url === `${ORIGIN}/Orem-inventory-photos/K040002.jpeg`) {
          return new Response("Not Found", { status: 404 });
        }

        return new Response("Unexpected", { status: 500 });
      },
    });

    const recording: RecordedRun = { source: "utpap", day: DAY, runId: "utpap-unit", pages };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithLowFloors(3),
        recording,
        photoMirror: mirror,
        wrapFetch: (base) => async (input, init) => {
          htmlUserAgents.add(new Headers(init?.headers).get("user-agent") ?? "");

          return base(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.chunksExecuted).toBeGreaterThanOrEqual(4);
    expect(result.cursorExceededSoftLimit).toBe(false);
    expect([...htmlUserAgents].every((ua) => ua.startsWith("Mozilla/5.0"))).toBe(true);
    expect([...photoUserAgents]).toEqual(["JunkyardIndex/1.0"]);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    expect(result.finalOutcome.outcomes).toHaveLength(2);

    for (const o of result.finalOutcome.outcomes) {
      expect(VerifiedYardOutcomes.$is("AcceptedYard")(o)).toBe(true);
    }

    const byVin = new Map<string, CensusVehicle>(
      result.vehicles.map((e) => [e.vehicle.vin, e.vehicle]),
    );

    expect(byVin.size).toBe(12);
    expect(byVin.get("1FAHP3F24CL123456")?.imageUrl).toBe(
      `https://junkyardindex.com/api/inventory-photos/m/2026-12/${HASH_OGDEN}`,
    );
    expect(byVin.get("1FAHP3F24CL123456")?.availableDate).toBe("2026-12-20T00:00:00.000Z");

    // Oversized photo (> 4 MB) emitted photoless without retrying forever.
    expect(byVin.get("1B7GG23Y5RS528822")?.imageUrl).toBeNull();
    expect(photoDownloads.filter((u) => u.endsWith("A035669.jpeg"))).toHaveLength(1);

    // Orem mirrored + 404 photoless fallback.
    expect(byVin.get("2HGFB2F59FH123456")?.imageUrl).toBe(
      `https://junkyardindex.com/api/inventory-photos/m/2026-12/${HASH_OREM}`,
    );
    expect(byVin.get("1HGCR2F32GA123457")?.imageUrl).toBeNull();

    // Blank-make excluded donor recorded as rejected (never published).
    expect(byVin.has("JYA4DUC04NA013260")).toBe(false);
    expect(result.rejectedDetails.some((r) => r.vin === "JYA4DUC04NA013260")).toBe(true);
  });

  test("isolates per-yard owner-guard failure so Orem still publishes when Ogden fails", async () => {
    const oremCar: FixtureXmlAsset = {
      code: "1065",
      stock: "K040001",
      year: "2015",
      make: "HONDA",
      model: "CIVIC",
      row: "3",
      date: "2026-12-21T12:00:00.000",
      color: "SILVER",
      vin: "2HGFB2F59FH123456",
      photoSrc: null,
    };

    const pages: RecordedPageEntry[] = [
      makePage(`${ORIGIN}/ogden-inventory/`, ownerHtml("1064", true)),
      makePage(`${ORIGIN}/orem-inventory/`, ownerHtml("1065")),
      makePage(`${ORIGIN}/orem-premium-inventory/`, premiumHtml("1065")),
      makePage(`${ORIGIN}/invupdPremiumOrem.html`, scriptHtml("1065")),
      makePage(`${ORIGIN}/1065_inventory.xml`, renderXml([oremCar]), "text/xml; charset=utf-8"),
      makePage(`${ORIGIN}/search-inventory_orem.php`, renderMakeSelect(["HONDA"])),
      makePage(`${ORIGIN}/search-inventory_orem.php?make=HONDA&model=`, renderMakeTable([oremCar])),
    ];

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithLowFloors(),
        recording: { source: "utpap", day: DAY, runId: "utpap-isolation", pages },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const byCode = new Map(
      result.finalOutcome.outcomes.map((o) => [
        VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code,
        o,
      ]),
    );

    const ogden = byCode.get("1064");
    const orem = byCode.get("1065");

    expect(ogden !== undefined && VerifiedYardOutcomes.$is("KeptYard")(ogden)).toBe(true);
    expect(orem !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(orem)).toBe(true);
    expect(result.vehicles).toHaveLength(1);
    expect(result.vehicles[0]?.vehicle.locationCode).toBe("1065");
  });

  test("fails closed on XML/PHP stock count mismatch for a yard", async () => {
    const oremCar: FixtureXmlAsset = {
      code: "1065",
      stock: "K040001",
      year: "2015",
      make: "HONDA",
      model: "CIVIC",
      row: "3",
      date: "2026-12-21T12:00:00.000",
      color: "SILVER",
      vin: "2HGFB2F59FH123456",
    };

    const pages: RecordedPageEntry[] = [
      makePage(`${ORIGIN}/ogden-inventory/`, ownerHtml("1064", true)),
      makePage(`${ORIGIN}/orem-inventory/`, ownerHtml("1065")),
      makePage(`${ORIGIN}/orem-premium-inventory/`, premiumHtml("1065")),
      makePage(`${ORIGIN}/invupdPremiumOrem.html`, scriptHtml("1065")),
      makePage(`${ORIGIN}/1065_inventory.xml`, renderXml([oremCar]), "text/xml; charset=utf-8"),
      makePage(`${ORIGIN}/search-inventory_orem.php`, renderMakeSelect(["HONDA"])),
      makePage(`${ORIGIN}/search-inventory_orem.php?make=HONDA&model=`, renderMakeTable([])),
    ];

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithLowFloors(),
        recording: { source: "utpap", day: DAY, runId: "utpap-mismatch", pages },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(result.finalOutcome)).toBe(true);
  });

  test("reuses legacy /api/inventory-photos/<sha256> URLs during photo outage and retries transient HTTP 500 on make pages", async () => {
    const oremCar: FixtureXmlAsset = {
      code: "1065",
      stock: "K040001",
      year: "2015",
      make: "HONDA",
      model: "CIVIC",
      row: "3",
      date: "2026-12-21T12:00:00.000",
      color: "SILVER",
      vin: "2HGFB2F59FH123456",
      photoSrc: "/Orem-inventory-photos/K040001.jpeg",
    };

    const legacyOremUrl = `https://junkyardindex.com/api/inventory-photos/${HASH_OREM}`;

    const priorOremCar: CensusVehicle = {
      source: "utpap",
      vin: oremCar.vin,
      year: 2015,
      make: "Honda",
      model: "CIVIC",
      color: "Silver",
      stockNumber: oremCar.stock,
      imageUrl: legacyOremUrl,
      availableDate: "2026-12-21T00:00:00.000Z",
      locationCode: "1065",
      locationName: "Utah Pic-A-Part Orem",
      locationCity: "Orem",
      state: "Utah",
      stateAbbr: "UT",
      lat: 40.2926496,
      lng: -111.7331302,
      section: null,
      row: "3",
      space: null,
      detailsUrl: `${ORIGIN}/search-inventory_orem.php?make=HONDA&model=`,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const pages: RecordedPageEntry[] = [
      makePage(`${ORIGIN}/ogden-inventory/`, ownerHtml("1064", true)),
      makePage(`${ORIGIN}/orem-inventory/`, ownerHtml("1065")),
      makePage(`${ORIGIN}/orem-premium-inventory/`, premiumHtml("1065")),
      makePage(`${ORIGIN}/invupdPremiumOrem.html`, scriptHtml("1065")),
      makePage(`${ORIGIN}/1065_inventory.xml`, renderXml([oremCar]), "text/xml; charset=utf-8"),
      makePage(`${ORIGIN}/search-inventory_orem.php`, renderMakeSelect(["HONDA"])),
      makePage(`${ORIGIN}/search-inventory_orem.php?make=HONDA&model=`, renderMakeTable([oremCar])),
    ];

    let makePageCalls = 0;

    const outageMirror = createInMemoryPhotoMirror({
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
    });

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithLowFloors(),
        recording: { source: "utpap", day: DAY, runId: "utpap-legacy-and-500", pages },
        photoMirror: outageMirror,
        priorState: {
          priorCountsByYard: new Map([["1065", 1]]),
          priorVehiclesByYard: new Map([["1065", [priorOremCar]]]),
        },
        wrapFetch: (base) => async (input, init) => {
          const url = input instanceof URL ? input.href : input;

          if (url === `${ORIGIN}/search-inventory_orem.php?make=HONDA&model=`) {
            makePageCalls += 1;

            if (makePageCalls === 1) {
              return new Response("Internal Server Error", { status: 500 });
            }
          }

          return base(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(makePageCalls).toBe(2);
    expect(outageMirror.downloadCount()).toBe(0);
    expect(result.vehicles).toHaveLength(1);
    expect(result.vehicles[0]?.vehicle.imageUrl).toBe(legacyOremUrl);
  });

  test("configures 10% notReadMaxRatio and deferrableStatuses [500, 502, 503, 504]", () => {
    expect(UTPAP_SOURCE.site.limits?.notReadMaxRatio?.value).toBe(0.1);
    const started = UTPAP_SOURCE.start({ priorCountsByYard: new Map() });

    expect(started.pages.length).toBeGreaterThan(0);

    for (const page of started.pages) {
      expect(page.deferrableStatuses).toEqual([500, 502, 503, 504, 520, 521, 522, 523, 524]);
    }
  });
});
