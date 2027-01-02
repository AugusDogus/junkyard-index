import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { NVPAP_SOURCE } from "./nvpap.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://nvpap.com";

const CONTACT_HTML = `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(
  {
    department: [
      {
        name: "Nevada Pic-A-Part - Las Vegas",
        telephone: "+1-702-643-1776",
        address: {
          streetAddress: "5100 N. Lamb Blvd. #5",
          addressLocality: "North Las Vegas",
          addressRegion: "NV",
          postalCode: "89115",
          addressCountry: "US",
        },
      },
      {
        name: "Nevada Pic-A-Part - Henderson",
        telephone: "+1-702-565-1414",
        address: {
          streetAddress: "110 W. Rolly Str.",
          addressLocality: "Henderson",
          addressRegion: "NV",
          postalCode: "89015",
          addressCountry: "US",
        },
      },
    ],
  },
)}</script></head><body></body></html>`;

function encodeStockBody(
  rows: readonly {
    readonly make: string;
    readonly model: string;
    readonly year: number;
    readonly vin: string;
    readonly store: 1074 | 1075;
    readonly stock: string;
    readonly row: string;
    readonly color: string;
    readonly date: string;
  }[],
): string {
  const html =
    rows.length === 0
      ? '<div class="body-search-results"><div class="body-search-results__empty">None</div></div>'
      : `<div class="body-search-results"><div class="products-body-search">${rows
          .map(
            (r, idx) =>
              `<div class="products-body-search__item" id="pt1-row-${idx}">` +
              `<div class="products-body-search__store">${r.store === 1074 ? "Las Vegas" : "Henderson"}</div>` +
              `<div class="products-body-search__stock">${r.stock}</div>` +
              `<div class="products-body-search__year">${r.year}</div>` +
              `<div class="products-body-search__model">${r.make} ${r.model}</div>` +
              `<div class="products-body-search__color">${r.color}</div>` +
              `<div class="products-body-search__row">${r.row}</div>` +
              `<div class="products-body-search__date">${r.date}</div>` +
              `<button data-pt1-vin="${r.vin}">VIN</button>` +
              `<img src="${ORIGIN}/photos/preview_photos/${r.stock}_left.JPG" />` +
              `</div>`,
          )
          .join("")}</div></div>`;

  const json = JSON.stringify({
    search_results: rows.map((r) => [r.make, r.model, r.year, r.vin, 0, r.store]),
  });

  return `${String(html.length).padStart(6, "0")}\n${html}${json}`;
}

function stockFrame(code: "1074" | "1075", year: number, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "nvpap",
      day: DAY,
      runId: "nvpap-test",
      request: {
        method: "POST",
        url: `${ORIGIN}/wp-json/pt1/v1/vehicle-stock`,
        requestBody: `makes=0&models=0&years=${year}&beginDate=&store=${code}`,
      },
      response: {
        status: 200,
        finalUrl: `${ORIGIN}/wp-json/pt1/v1/vehicle-stock`,
        headers: { "content-type": "text/plain; charset=UTF-8" },
      },
    },
    bodyText,
  };
}

const NVPAP_LOW_FLOOR =
  NVPAP_SOURCE.yards.kind === "static"
    ? {
        ...NVPAP_SOURCE,
        yards: {
          kind: "static" as const,
          yards: NVPAP_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
        },
      }
    : NVPAP_SOURCE;

const LV_ROW = {
  make: "Honda",
  model: "Accord",
  year: 2014,
  vin: "1HGCM82633A100001",
  store: 1074 as const,
  stock: "L123456",
  row: "Row 14",
  color: "RED",
  date: "Dec 28, 2026",
};

const HEND_ROW = {
  make: "Ford",
  model: "Focus",
  year: 2017,
  vin: "1FA6P8CF5H5100003",
  store: 1075 as const,
  stock: "H654321",
  row: "Row 7",
  color: "WHITE",
  date: "Dec 27, 2026",
};

const EMPTY = encodeStockBody([]);

/** One Honda in Las Vegas and one Ford in Henderson. */
function recordingOf(input: {
  readonly contactHtml?: string;
  readonly hendersonStock?: string;
}): RecordedRun {
  const hendRow = { ...HEND_ROW, stock: input.hendersonStock ?? HEND_ROW.stock };

  const pages: RecordedPageEntry[] = [
    {
      envelope: {
        version: 1,
        source: "nvpap",
        day: DAY,
        runId: "nvpap-test",
        request: { method: "GET", url: `${ORIGIN}/contact.html`, requestBody: null },
        response: {
          status: 200,
          finalUrl: `${ORIGIN}/contact.html`,
          headers: { "content-type": "text/html" },
        },
      },
      bodyText: input.contactHtml ?? CONTACT_HTML,
    },
    stockFrame("1074", 0, encodeStockBody([LV_ROW])),
    stockFrame("1075", 0, encodeStockBody([hendRow])),
  ];

  for (let y = 1886; y <= 2100; y += 1) {
    pages.push(stockFrame("1074", y, y === 2014 ? encodeStockBody([LV_ROW]) : EMPTY));
    pages.push(stockFrame("1075", y, y === 2017 ? encodeStockBody([hendRow]) : EMPTY));
  }

  return { source: "nvpap", day: DAY, runId: "nvpap-test", pages };
}

const contactChecksOf = (outcome: ChunkRunOutcome) =>
  ChunkRunOutcome.$is("Complete")(outcome) ? outcome.contactChecks : null;

describe("nvpap unified-engine source", () => {
  test("verifies /contact.html once, checks broad controls, enforces per-yard minimums, and enumerates both NV yards", async () => {
    expect(NVPAP_SOURCE.site.userAgentProfile).toBe("bot");

    if (NVPAP_SOURCE.yards.kind === "static") {
      const floors = Object.fromEntries(
        NVPAP_SOURCE.yards.yards.map((y) => [y.code, y.initialMinimumCount]),
      );

      expect(floors).toEqual({ "1074": 727, "1075": 365 });

      expect(NVPAP_SOURCE.yards.yards.find((y) => y.code === "1075")?.postalCode).toBe("89015");
    }

    const recording = recordingOf({});

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: NVPAP_LOW_FLOOR, recording, maxChunks: 20 }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(433);
    expect(res.vehicles.length).toBe(2);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const accepted = res.finalOutcome.outcomes.filter(VerifiedYardOutcomes.$is("AcceptedYard"));

      expect(accepted.length).toBe(2);
    }

    const lv = res.vehicles.find((v) => v.vehicle.locationCode === "1074")?.vehicle;

    expect(lv?.row).toBe("Row 14");
    expect(lv?.color).toBe("Red");
    expect(lv?.imageUrl).toBe(`${ORIGIN}/photos/preview_photos/L123456_left.JPG`);
  });

  test("a changed Henderson ZIP and phone still publish both yards and are reported across chunks", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: NVPAP_LOW_FLOOR,
        recording: recordingOf({
          contactHtml: CONTACT_HTML.replace("89015", "89099").replace("565-1414", "555-0100"),
        }),
        maxChunks: 20,
      }),
    );

    expect(res.chunksExecuted).toBeGreaterThan(1);
    expect(res.vehicles).toHaveLength(2);
    expect(contactChecksOf(res.finalOutcome)).toMatchObject([
      { yard: "1074", changes: [] },
      {
        yard: "1075",
        name: "Nevada Pic-A-Part Henderson",
        changes: [
          { field: "postalCode", ours: "89015", theirs: "89099" },
          { field: "phone", ours: "+1-702-565-1414", theirs: "+1-702-555-0100" },
        ],
      },
    ]);
  });

  test("a contact detail the site drops is reported and does not stop the yard", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: NVPAP_LOW_FLOOR,
        recording: recordingOf({
          contactHtml: CONTACT_HTML.replace('"telephone":"+1-702-565-1414",', ""),
        }),
        maxChunks: 20,
      }),
    );

    expect(res.vehicles).toHaveLength(2);
    expect(contactChecksOf(res.finalOutcome)).toMatchObject([
      { yard: "1074", changes: [] },
      { yard: "1075", changes: [{ field: "phone", theirs: "not shown" }] },
    ]);
  });

  test("another store name or a missing store stops both yards", async () => {
    for (const contactHtml of [
      CONTACT_HTML.replace("Nevada Pic-A-Part - Henderson", "Silver State Auto - Henderson"),
      CONTACT_HTML.replace("Nevada Pic-A-Part - Henderson", "Nevada Pic-A-Part - Las Vegas"),
      "<!doctype html><html><head><title>Just a moment...</title></head><body></body></html>",
    ]) {
      const res = await Effect.runPromise(
        replayRecordedRun({
          definition: NVPAP_LOW_FLOOR,
          recording: recordingOf({ contactHtml }),
          maxChunks: 20,
        }),
      );

      expect(res.finalOutcome._tag).toBe("Failed");
      expect(res.vehicles).toHaveLength(0);
    }
  });

  test("a Henderson car with a Las Vegas stock number holds that yard, and its changed ZIP is not reported", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: NVPAP_LOW_FLOOR,
        recording: recordingOf({
          contactHtml: CONTACT_HTML.replace("89015", "89099"),
          hendersonStock: "L654321",
        }),
        maxChunks: 20,
      }),
    );

    expect(res.vehicles.map((v) => v.vehicle.locationCode)).toEqual(["1074"]);
    expect(contactChecksOf(res.finalOutcome)).toMatchObject([{ yard: "1074", changes: [] }]);
  });

  test("fails closed on unknown yardCode instead of defaulting to 1074", () => {
    expect(() =>
      NVPAP_SOURCE.read(
        {
          key: "nvpap:9999:broad",
          kind: "directory",
          url: `${ORIGIN}/wp-json/pt1/v1/vehicle-stock`,
          expectedMime: "text/html",
          yardCode: "9999",
        },
        {
          finalUrl: `${ORIGIN}/wp-json/pt1/v1/vehicle-stock`,
          status: 200,
          fetchedAt: Date.now(),
          cache: { cfCacheStatus: null, ageSeconds: null },
          contentType: "text/plain",
          bytes: 0,
          body: "",
        },
        { state: { pendingByYard: {}, emittedByYard: {} } },
      ),
    ).toThrow(/unknown yard code/iu);
  });
});
