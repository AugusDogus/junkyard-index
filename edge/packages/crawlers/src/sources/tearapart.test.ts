import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { TEARAPART_SOURCE } from "./tearapart.ts";

const DAY: IngestionDay = "2026-12-29";
const FIXTURE_DIR = resolve(import.meta.dir, "../../../../../src/server/ingestion/fixtures");

const inventoryHtml = readFileSync(resolve(FIXTURE_DIR, "tap-tearapart-inventory.html"), "utf8");
const storesHtml = readFileSync(resolve(FIXTURE_DIR, "tap-tearapart-stores.html"), "utf8");

const slcJsonRaw = readFileSync(
  resolve(FIXTURE_DIR, "tap-tearapart-search-salt-lake-city.json"),
  "utf8",
);

const ogdenJsonRaw = readFileSync(resolve(FIXTURE_DIR, "tap-tearapart-search-ogden.json"), "utf8");

// Sample legacy fixtures contain 8 vehicles while retaining full-yard banner counts (837/794).
const slcJson = slcJsonRaw.replace("<b>837</b>", "<b>8</b>");
const ogdenJson = ogdenJsonRaw.replace("<b>794</b>", "<b>8</b>");

const NONCE_MATCH = /"sif_ajax_nonce":"([^"]+)"/u.exec(inventoryHtml);
const NONCE = NONCE_MATCH?.[1] ?? "";
const AJAX_URL = "https://tearapart.com/wp-admin/admin-ajax.php";

function makePage(input: {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly requestBody: string | null;
  readonly bodyText: string;
}): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "tearapart",
      day: DAY,
      runId: "tap-fixture",
      request: {
        method: input.method,
        url: input.url,
        requestBody: input.requestBody,
      },
      response: {
        status: 200,
        finalUrl: input.url,
        headers: { "content-type": "text/html; charset=UTF-8" },
      },
    },
    bodyText: input.bodyText,
  };
}

function searchBody(store: string): string {
  return new URLSearchParams({
    action: "sif_search_products",
    sif_verify_request: NONCE,
    sif_form_field_store: store,
    sif_form_field_make: "Any",
    sif_form_field_model: "Any",
    "sorting[key]": "iyear",
    "sorting[state]": "0",
    "sorting[type]": "int",
  }).toString();
}

describe("Tear-A-Part unified-engine source", () => {
  test("bootstraps once and replays both Utah yards from WordPress admin-ajax text/html responses", async () => {
    const recording: RecordedRun = {
      source: "tearapart",
      day: DAY,
      runId: "tap-fixture",
      pages: [
        makePage({
          method: "GET",
          url: "https://tearapart.com/inventory/",
          requestBody: null,
          bodyText: inventoryHtml,
        }),
        makePage({
          method: "POST",
          url: AJAX_URL,
          requestBody: new URLSearchParams({
            action: "sif_get_stores",
            sif_verify_request: NONCE,
          }).toString(),
          bodyText: storesHtml,
        }),
        makePage({
          method: "POST",
          url: AJAX_URL,
          requestBody: searchBody("SALT LAKE CITY"),
          bodyText: slcJson,
        }),
        makePage({
          method: "POST",
          url: AJAX_URL,
          requestBody: searchBody("OGDEN"),
          bodyText: ogdenJson,
        }),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: TEARAPART_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(4);
    expect(res.vehicles.length).toBeGreaterThan(0);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      expect(res.finalOutcome.outcomes).toHaveLength(2);

      for (const o of res.finalOutcome.outcomes) {
        expect(VerifiedYardOutcomes.$is("AcceptedYard")(o)).toBe(true);
      }
    }

    for (const entry of res.vehicles) {
      expect(entry.vehicle.imageUrl).not.toBe(
        "https://tearapart.com/inventory-photos/resized-images/coming-soon-150x113.png",
      );
      expect(entry.vehicle.pricesUrl).toBe("https://tearapart.com/price-list/");
    }
  });

  test("fails closed when plugin path changes or store search returns success=false", async () => {
    const badPlugin: RecordedRun = {
      source: "tearapart",
      day: DAY,
      runId: "tap-bad-plugin",
      pages: [
        makePage({
          method: "GET",
          url: "https://tearapart.com/inventory/",
          requestBody: null,
          bodyText: inventoryHtml.replaceAll("tap-inventory-search-system", "other-plugin"),
        }),
      ],
    };

    const pluginRes = await Effect.runPromise(
      replayRecordedRun({
        definition: TEARAPART_SOURCE,
        recording: badPlugin,
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(pluginRes.finalOutcome)).toBe(true);

    const failedStore: RecordedRun = {
      source: "tearapart",
      day: DAY,
      runId: "tap-fail-store",
      pages: [
        makePage({
          method: "GET",
          url: "https://tearapart.com/inventory/",
          requestBody: null,
          bodyText: inventoryHtml,
        }),
        makePage({
          method: "POST",
          url: AJAX_URL,
          requestBody: new URLSearchParams({
            action: "sif_get_stores",
            sif_verify_request: NONCE,
          }).toString(),
          bodyText: storesHtml,
        }),
        makePage({
          method: "POST",
          url: AJAX_URL,
          requestBody: searchBody("SALT LAKE CITY"),
          bodyText: JSON.stringify({ success: false, message: "Nonce expired", products: [] }),
        }),
        makePage({
          method: "POST",
          url: AJAX_URL,
          requestBody: searchBody("OGDEN"),
          bodyText: ogdenJson,
        }),
      ],
    };

    const storeRes = await Effect.runPromise(
      replayRecordedRun({
        definition: TEARAPART_SOURCE,
        recording: failedStore,
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(storeRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(storeRes.finalOutcome)) {
      const slc = storeRes.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "SALT LAKE CITY",
      );

      const ogden = storeRes.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "OGDEN",
      );

      expect(slc).toBeDefined();
      expect(ogden).toBeDefined();
    }

    // Stated-total mismatch (8 returned vs 837 stated) must hold both yards fail-closed
    const mismatchRes = await Effect.runPromise(
      replayRecordedRun({
        definition: TEARAPART_SOURCE,
        recording: {
          source: "tearapart",
          day: DAY,
          runId: "tap-mismatch",
          pages: [
            makePage({
              method: "GET",
              url: "https://tearapart.com/inventory/",
              requestBody: null,
              bodyText: inventoryHtml,
            }),
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: new URLSearchParams({
                action: "sif_get_stores",
                sif_verify_request: NONCE,
              }).toString(),
              bodyText: storesHtml,
            }),
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: searchBody("SALT LAKE CITY"),
              bodyText: slcJsonRaw,
            }),
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: searchBody("OGDEN"),
              bodyText: ogdenJsonRaw,
            }),
          ],
        },
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(mismatchRes.finalOutcome)).toBe(true);
  });

  test("holds a yard on yard_city mismatch, preserves non-canonical VINs via ~nv1:, retries HTTP 500, and sends JunkyardIndex/1.0 UA", async () => {
    const observedUas: string[] = [];

    const wrongCityRes = await Effect.runPromise(
      replayRecordedRun({
        definition: TEARAPART_SOURCE,
        recording: {
          source: "tearapart",
          day: DAY,
          runId: "tap-wrong-city",
          pages: [
            makePage({
              method: "GET",
              url: "https://tearapart.com/inventory/",
              requestBody: null,
              bodyText: inventoryHtml,
            }),
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: new URLSearchParams({
                action: "sif_get_stores",
                sif_verify_request: NONCE,
              }).toString(),
              bodyText: storesHtml,
            }),
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: searchBody("SALT LAKE CITY"),
              bodyText: slcJson,
            }),
            // Serve Salt Lake City's body when Ogden is requested
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: searchBody("OGDEN"),
              bodyText: slcJson,
            }),
          ],
        },
        maxTransientAdvances: 0,
        wrapFetch: (baseFetch) => async (input, init) => {
          const ua = new Headers(init?.headers).get("user-agent");

          if (ua !== null) observedUas.push(ua);

          return baseFetch(input, init);
        },
      }),
    );

    expect(observedUas.length).toBeGreaterThan(0);
    expect(observedUas.every((ua) => ua === "JunkyardIndex/1.0")).toBe(true);
    expect(ChunkRunOutcome.$is("Complete")(wrongCityRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(wrongCityRes.finalOutcome)) {
      const ogdenHeld = wrongCityRes.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "OGDEN",
      );

      const slcAccepted = wrongCityRes.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "SALT LAKE CITY",
      );

      expect(ogdenHeld).toBeDefined();
      expect(slcAccepted).toBeDefined();
    }

    // Transient HTTP 500 recovers in place + non-canonical 16-char VIN preserved under ~nv1:
    const nonCanonicalSlc = JSON.stringify({
      success: true,
      message: "<b>1</b> - result(s) found",
      products: [
        {
          yard_city: "SALT LAKE CITY",
          stocknumber: "STK241625",
          iyear: "2002",
          make: "VOLKSWAGEN",
          model: "EUROVAN",
          color: "WHITE",
          vin: "WV2MB47052H02378",
          image_url: "",
        },
      ],
    });

    const retryRes = await Effect.runPromise(
      replayRecordedRun({
        definition: TEARAPART_SOURCE,
        recording: {
          source: "tearapart",
          day: DAY,
          runId: "tap-500-and-nv1",
          pages: [
            makePage({
              method: "GET",
              url: "https://tearapart.com/inventory/",
              requestBody: null,
              bodyText: inventoryHtml,
            }),
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: new URLSearchParams({
                action: "sif_get_stores",
                sif_verify_request: NONCE,
              }).toString(),
              bodyText: storesHtml,
            }),
            {
              envelope: {
                version: 1,
                source: "tearapart",
                day: DAY,
                runId: "tap-500-and-nv1",
                request: {
                  method: "POST",
                  url: AJAX_URL,
                  requestBody: searchBody("SALT LAKE CITY"),
                },
                response: {
                  status: 500,
                  finalUrl: AJAX_URL,
                  headers: { "content-type": "text/html; charset=UTF-8" },
                },
              },
              bodyText: "Internal Server Error",
            },
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: searchBody("SALT LAKE CITY"),
              bodyText: nonCanonicalSlc,
            }),
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: searchBody("OGDEN"),
              bodyText: ogdenJson,
            }),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(retryRes.finalOutcome)).toBe(true);
    const eurovan = retryRes.vehicles.find((v) => v.vehicle.stockNumber === "STK241625")?.vehicle;
    expect(eurovan?.vin).toBe("~nv1:tearapart:SALT%20LAKE%20CITY:STK241625:g1");
  });

  test("subtracts repeated VINs from claimedTotal without keeping 5 departed cars live and throws when result(s) found wording is missing", async () => {
    const makeTapVin = (index: number): string => {
      const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
      const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
      const values = "12345678123457923456789";
      const prefix8 = "1GNDT13S";
      const suffix8 = `22${String(200000 + index).slice(-6)}`;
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
    };

    const makeProduct = (index: number, vinOverride?: string) => ({
      yard_city: "SALT LAKE CITY",
      stocknumber: `STK${10000 + index}`,
      iyear: "2012",
      make: "CHEVROLET",
      model: "TRAILBLAZER",
      color: "BLUE",
      vin: vinOverride ?? makeTapVin(index),
      image_url: "",
    });

    // 40 unique live cars + 1 repeated VIN row (41 total rows stated by banner)
    const slcProducts = [
      ...Array.from({ length: 40 }, (_, i) => makeProduct(i)),
      makeProduct(999, makeTapVin(0)),
    ];

    const slcWithDup = JSON.stringify({
      success: true,
      message: `<b>${slcProducts.length}</b> - result(s) found`,
      products: slcProducts,
    });

    const slcPriorVehicles: CensusVehicle[] = Array.from({ length: 45 }, (_, i) => ({
      source: "tearapart",
      vin: makeTapVin(i),
      year: 2012,
      make: "Chevrolet",
      model: "TRAILBLAZER",
      color: "Blue",
      stockNumber: `STK${10000 + i}`,
      imageUrl: null,
      availableDate: null,
      locationCode: "SALT LAKE CITY",
      locationName: "Tear-A-Part - Salt Lake City",
      locationCity: "Salt Lake City",
      state: "Utah",
      stateAbbr: "UT",
      lat: 40.7535,
      lng: -111.94,
      section: null,
      row: null,
      space: null,
      detailsUrl: null,
      partsUrl: "https://tearapart.com/price-list/",
      pricesUrl: "https://tearapart.com/price-list/",
      engine: null,
      trim: null,
      transmission: null,
    }));

    const dupRes = await Effect.runPromise(
      replayRecordedRun({
        definition: TEARAPART_SOURCE,
        recording: {
          source: "tearapart",
          day: DAY,
          runId: "tap-dup-prior",
          pages: [
            makePage({
              method: "GET",
              url: "https://tearapart.com/inventory/",
              requestBody: null,
              bodyText: inventoryHtml,
            }),
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: new URLSearchParams({
                action: "sif_get_stores",
                sif_verify_request: NONCE,
              }).toString(),
              bodyText: storesHtml,
            }),
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: searchBody("SALT LAKE CITY"),
              bodyText: slcWithDup,
            }),
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: searchBody("OGDEN"),
              bodyText: ogdenJson,
            }),
          ],
        },
        priorState: {
          priorCountsByYard: new Map([["SALT LAKE CITY", slcPriorVehicles.length]]),
          priorVehiclesByYard: new Map([["SALT LAKE CITY", slcPriorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(dupRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(dupRes.finalOutcome)) {
      const slcOutcome = dupRes.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "SALT LAKE CITY",
      );

      expect(slcOutcome).toBeDefined();

      if (slcOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(slcOutcome)) {
        expect(slcOutcome.observedCount).toBe(40);
        expect(slcOutcome.keptVehicles).toHaveLength(0);
      }
    }

    // Missing "result(s) found" wording in response.message must fail closed (hold SLC)
    const missingCountSlc = JSON.stringify({
      success: true,
      message: "Search completed",
      products: [makeProduct(0)],
    });

    const missingCountRes = await Effect.runPromise(
      replayRecordedRun({
        definition: TEARAPART_SOURCE,
        recording: {
          source: "tearapart",
          day: DAY,
          runId: "tap-missing-count",
          pages: [
            makePage({
              method: "GET",
              url: "https://tearapart.com/inventory/",
              requestBody: null,
              bodyText: inventoryHtml,
            }),
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: new URLSearchParams({
                action: "sif_get_stores",
                sif_verify_request: NONCE,
              }).toString(),
              bodyText: storesHtml,
            }),
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: searchBody("SALT LAKE CITY"),
              bodyText: missingCountSlc,
            }),
            makePage({
              method: "POST",
              url: AJAX_URL,
              requestBody: searchBody("OGDEN"),
              bodyText: ogdenJson,
            }),
          ],
        },
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(missingCountRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(missingCountRes.finalOutcome)) {
      const slcHeld = missingCountRes.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "SALT LAKE CITY",
      );

      expect(slcHeld).toBeDefined();
    }
  });
});
