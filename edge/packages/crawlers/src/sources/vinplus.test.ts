import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { ENGINE_LIMITS } from "../engine/limits.ts";
import { createInMemoryPhotoMirror } from "../engine/photo-mirror.ts";
import { EngineProgress, type EngineCursorEnvelope } from "../engine/progress.ts";
import {
  Schema,
  YardService,
  type CensusVehicle,
  type IngestionDay,
  type TransportKind,
} from "../engine/public.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import {
  TransportFailure,
  createHttpTransportAdapter,
  type TransportAdapter,
  type TransportRegistry,
} from "../engine/transport.ts";
import {
  createInMemoryPartStore,
  replayRecordedRun,
  type RecordedPageEntry,
} from "../testing/replay.ts";
import {
  VINPLUS_API,
  VINPLUS_APP_ORIGIN,
  VINPLUS_SEARCH_URL,
  createVinplusApiOnlySource,
  stableYardSmartPhotoUrl,
} from "../platforms/vinplus.ts";
import { VINPLUS_SOURCE } from "./vinplus.ts";

const DAY: IngestionDay = "2026-12-27";

const SAMPLE_JPEG = new Uint8Array([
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
  ...new Uint8Array(116),
  0xff,
  0xd9,
]);

const SAMPLE_HASH = createHash("sha256").update(SAMPLE_JPEG).digest("hex");

const VALID_VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
const VALID_VIN_LETTERS = "ABCDEFGHJKLMNPRSTUVWXYZ";
const VALID_VIN_VALUES = "12345678123457923456789";

const SearchReqSchema = Schema.fromJsonString(
  Schema.Struct({
    yard_id: Schema.String,
    year_min: Schema.NullOr(Schema.Int),
    year_max: Schema.NullOr(Schema.Int),
    make: Schema.NullOr(Schema.String),
    model: Schema.NullOr(Schema.String),
  }),
);

const decodeSearchReq = Schema.decodeUnknownSync(SearchReqSchema);

function validVin(prefix8: string, suffix8: string): string {
  const draft = `${prefix8}0${suffix8}`;
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";

    const val = /^\d$/u.test(ch)
      ? Number(ch)
      : Number(VALID_VIN_VALUES[VALID_VIN_LETTERS.indexOf(ch)]);

    sum += val * (VALID_VIN_WEIGHTS[i] ?? 0);
  }

  const rem = sum % 11;
  const check = rem === 10 ? "X" : String(rem);

  return `${prefix8}${check}${suffix8}`;
}

function makeConfigPage(yardId: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "vinplus",
      day: DAY,
      runId: "vinplus-7yards-unit",
      request: {
        method: "GET",
        url: `${VINPLUS_API}/api/yard-info/${yardId}`,
        requestBody: null,
      },
      response: {
        status: 200,
        finalUrl: `${VINPLUS_API}/api/yard-info/${yardId}`,
        headers: { "content-type": "application/json" },
      },
    },
    bodyText: JSON.stringify({
      success: true,
      yard_info: { yard_id: yardId, status: "active" },
    }),
  };
}

describe("VinPlus 7-yard API-only source module", () => {
  test("configures all 7 yards with exact operator IDs, stock patterns, hiddenSearch, US Auto Supply HEAD check, and Lubbock photo mirror", async () => {
    expect(VINPLUS_SOURCE.yards.kind).toBe("static");

    if (VINPLUS_SOURCE.yards.kind !== "static") return;

    expect(VINPLUS_SOURCE.yards.yards.map((y) => y.code)).toEqual([
      "pocatello",
      "ryans",
      "sterling-heights",
      "hinesville",
      "killeen",
      "lubbock",
      "indianapolis",
    ]);

    const headRequests: string[] = [];
    let pocatelloHadOrigin = false;

    const usAutoPriorCar: CensusVehicle = {
      source: "vinplus",
      vin: validVin("1FAHP3FN", "AW000001"),
      year: 2010,
      make: "Ford",
      model: "FOCUS",
      color: "Gray",
      stockNumber: "STK190001",
      imageUrl: "https://usautosupplymi.com/inventory-photos/STK190001.jpg",
      availableDate: "2026-12-10",
      locationCode: "sterling-heights",
      locationName: "US Auto Supply of Sterling Heights",
      locationCity: "Sterling Heights",
      state: "Michigan",
      stateAbbr: "MI",
      lat: 42.601893504252,
      lng: -83.036124488316,
      section: null,
      row: "10",
      space: null,
      detailsUrl: "https://vinplus.texnrewards.com/parts/us-auto-supply",
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const mirror = createInMemoryPhotoMirror({
      appOrigin: "https://junkyardindex.com",
      fetchImpl: async (input) => {
        const url = input instanceof URL ? input.href : input;

        if (url.startsWith("https://api.yardsmartapp.com/")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://s3.yardsmart.test/photo-1.jpg?sig=5min" },
          });
        }

        return new Response(SAMPLE_JPEG, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      },
    });

    const pages: RecordedPageEntry[] = [
      "u_pull_auto_parts_pocatello",
      "ryan_s_pick_a_part",
      "us_auto_supply",
      "yourpart",
      "195_used_auto_parts",
      "pick_ur_part",
      "indy_u_pull_it",
    ].map(makeConfigPage);

    // Override initialMinimumCount via a small wrapper? No: feed enough cars per yard OR test real
    // per-yard behavior on US Auto Supply + Lubbock while holding the other 5 via realistic counts.
    // Build a fast fake search backend returning exact per-yard floors (360 for sterling-heights, 361 for lubbock, etc.).
    const YARD_SPECS = [
      {
        yardId: "u_pull_auto_parts_pocatello",
        vendor: "U Pull Auto Parts Pocatello",
        count: 240,
        prefix: "STK",
        digits: 6,
        sys: "crush",
      },
      {
        yardId: "ryan_s_pick_a_part",
        vendor: "Ryan's Pick-A-Part",
        count: 470,
        prefix: "STK",
        digits: 6,
        sys: "crush",
      },
      {
        yardId: "us_auto_supply",
        vendor: "US Auto Supply",
        count: 365,
        prefix: "STK",
        digits: 6,
        sys: "crush",
      },
      {
        yardId: "yourpart",
        vendor: "YourPart",
        count: 160,
        prefix: "STK",
        digits: 6,
        sys: "crush",
      },
      {
        yardId: "195_used_auto_parts",
        vendor: "195 Used Auto Parts",
        count: 525,
        prefix: "STK",
        digits: 5,
        sys: "crush",
      },
      {
        yardId: "pick_ur_part",
        vendor: "Lubbock",
        count: 365,
        prefix: "",
        digits: 12,
        sys: "yardsmart",
      },
      {
        yardId: "indy_u_pull_it",
        vendor: "Indy U-Pull-It",
        count: 405,
        prefix: "STK",
        digits: 6,
        sys: "crush",
      },
    ] as const;

    interface Row {
      readonly stock: string;
      readonly year: number;
      readonly vin: string;
      readonly make: string;
      readonly model: string;
      readonly dateAdded: string;
      readonly imageUrl: string | null;
      readonly yardLocation: string;
      readonly sourceSystem: string;
    }

    const rowsByYardId = new Map<string, Row[]>();

    for (let yIdx = 0; yIdx < YARD_SPECS.length; yIdx += 1) {
      const spec = YARD_SPECS[yIdx];

      if (spec === undefined) continue;
      const list: Row[] = [];

      for (let i = 1; i <= spec.count; i += 1) {
        // Spread across 10 years so each single year is <= 55 cars (never triggers 100 cap).
        const year = 2005 + (i % 10);

        const stock = `${spec.prefix}${String(190000 + i)
          .slice(-spec.digits)
          .padStart(spec.digits, "0")}`;

        const vin = validVin(
          "1FAHP3FN",
          `${String.fromCharCode(65 + yIdx)}W${String(i).padStart(6, "0")}`,
        );

        let imageUrl: string | null = null;
        let dateAdded = "2026-12-26T09:00:00.000";

        if (spec.yardId === "us_auto_supply") {
          // Stock 190001 matches priorCar (must skip HEAD).
          // Stock 190002 is brand new (1 day old!) with 200 HEAD -> published immediately!
          // Stock 190003 is brand new with 404 HEAD -> published with imageUrl: null!
          if (i === 1) {
            list.push({
              stock: "STK190001",
              year: 2010,
              vin: usAutoPriorCar.vin,
              make: "FORD",
              model: "FOCUS",
              dateAdded: "2026-12-10T09:00:00.000",
              imageUrl: "https://usautosupplymi.com/inventory-photos/STK190001.jpg",
              yardLocation: spec.vendor,
              sourceSystem: spec.sys,
            });
            continue;
          }

          if (i === 2 || i === 3) {
            imageUrl = `https://usautosupplymi.com/inventory-photos/${stock}.jpg`;
          }
        }

        if (spec.yardId === "pick_ur_part") {
          dateAdded = "2026-06-17T08:26:28.877022-05:00";

          if (i === 1 || i === 2) {
            imageUrl = `https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/signed-token-${i}/lubbock-photo-${i}.jpg`;
          }
        }

        list.push({
          stock,
          year,
          vin,
          make: "FORD",
          model: "FOCUS",
          dateAdded,
          imageUrl,
          yardLocation: spec.vendor,
          sourceSystem: spec.sys,
        });
      }

      // Add 1 bad check-digit VIN on ryans to verify check-digit enforcement.
      if (spec.yardId === "ryan_s_pick_a_part") {
        const good = validVin("1FAHP3FN", "BW999999");
        const badCheck = good[8] === "0" ? "1" : "0";

        list.push({
          stock: "STK999999",
          year: 2012,
          vin: `${good.slice(0, 8)}${badCheck}${good.slice(9)}`,
          make: "FORD",
          model: "FOCUS",
          dateAdded: "2026-12-26T09:00:00.000",
          imageUrl: null,
          yardLocation: spec.vendor,
          sourceSystem: spec.sys,
        });
      }

      rowsByYardId.set(spec.yardId, list);
    }

    const wrapFetch =
      (baseFetch: (input: string | URL, init?: RequestInit) => Promise<Response>) =>
      async (input: string | URL, init?: RequestInit): Promise<Response> => {
        const url = input instanceof URL ? input.href : input;
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.startsWith("https://usautosupplymi.com/inventory-photos/")) {
          headRequests.push(`${method} ${url}`);

          if (url.endsWith("/STK190002.jpg")) {
            return new Response(null, {
              status: 200,
              headers: {
                "content-type": "image/jpeg",
                "cf-cache-status": "HIT",
                age: "86400",
              },
            });
          }

          return new Response("<html>404</html>", {
            status: 404,
            headers: { "content-type": "text/html" },
          });
        }

        if (url === `${VINPLUS_API}/api/yard-info/u_pull_auto_parts_pocatello`) {
          const hdrs = new Headers(init?.headers);

          if (hdrs.has("origin") || hdrs.has("referer")) pocatelloHadOrigin = true;
        }

        if (url !== VINPLUS_SEARCH_URL) return baseFetch(input, init);

        const body = decodeSearchReq(String(init?.body ?? "{}"));

        if (body.yard_id === "u_pull_auto_parts_pocatello") {
          const hdrs = new Headers(init?.headers);

          if (hdrs.has("origin") || hdrs.has("referer")) pocatelloHadOrigin = true;
        }

        const all = rowsByYardId.get(body.yard_id) ?? [];

        const matched = all.filter((r) => {
          if (body.year_min !== null && r.year < body.year_min) return false;

          if (body.year_max !== null && r.year > body.year_max) return false;

          if (body.make !== null && r.make !== body.make) return false;

          if (body.model !== null && r.model !== body.model) return false;

          return true;
        });

        const sliced = matched.slice(0, 100);

        return new Response(
          JSON.stringify({
            success: true,
            match_count: sliced.length,
            matches: sliced.map((r) => ({
              stock: r.stock,
              year: r.year,
              yardLocation: r.yardLocation,
              sourceSystem: r.sourceSystem,
              vin: r.vin,
              make: r.make,
              model: r.model,
              dateAdded: r.dateAdded,
              imageUrl: r.imageUrl,
            })),
            search_criteria: {
              yard_id: body.yard_id,
              year_min: body.year_min,
              year_max: body.year_max,
              make: body.make,
              model: body.model,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: VINPLUS_SOURCE,
        recording: { source: "vinplus", day: DAY, runId: "vinplus-7yards-unit", pages },
        wrapFetch,
        photoMirror: mirror,
        priorState: {
          priorCountsByYard: new Map([["sterling-heights", 1]]),
          priorVehiclesByYard: new Map([["sterling-heights", [usAutoPriorCar]]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    expect(result.finalOutcome.outcomes).toHaveLength(7);

    for (const o of result.finalOutcome.outcomes) {
      expect(VerifiedYardOutcomes.$is("AcceptedYard")(o)).toBe(true);
    }

    // Pocatello hiddenSearch MUST omit Origin and Referer headers.
    expect(pocatelloHadOrigin).toBe(false);

    // US Auto Supply HEAD checks: STK190001 skipped (already verified in priorRun),
    // STK190002 (200 even with CDN age=86400) got its photo immediately, STK190003 (404) got null.
    expect(headRequests.sort()).toEqual([
      "HEAD https://usautosupplymi.com/inventory-photos/STK190002.jpg",
      "HEAD https://usautosupplymi.com/inventory-photos/STK190003.jpg",
    ]);

    const usCars = new Map(
      result.vehicles
        .filter((e) => e.vehicle.locationCode === "sterling-heights")
        .map((e) => [e.vehicle.stockNumber, e.vehicle]),
    );

    expect(usCars.get("STK190001")?.imageUrl).toBe(
      "https://usautosupplymi.com/inventory-photos/STK190001.jpg",
    );
    expect(usCars.get("STK190002")?.imageUrl).toBe(
      "https://usautosupplymi.com/inventory-photos/STK190002.jpg",
    );
    expect(usCars.get("STK190003")?.imageUrl).toBeNull();

    // Lubbock mirrored both expiring YardSmart photos into month-bucketed
    // /api/inventory-photos/m/2026-12/<sha256> URLs and preserved its offset availableDate.
    const lubCars = new Map(
      result.vehicles
        .filter((e) => e.vehicle.locationCode === "lubbock")
        .map((e) => [e.vehicle.stockNumber, e.vehicle]),
    );

    expect(lubCars.get("000000190001")?.imageUrl).toBe(
      `https://junkyardindex.com/api/inventory-photos/m/2026-12/${SAMPLE_HASH}`,
    );
    expect(lubCars.get("000000190001")?.availableDate).toBe("2026-06-17T08:26:28.877022-05:00");
    expect(mirror.downloadCount()).toBe(2);

    // Bad check-digit VIN on ryans was rejected.
    expect(result.rejectedDetails.some((d) => d.context?.stockNumber === "STK999999")).toBe(true);

    // Re-running without photoMirror NEVER leaks an expiring api.yardsmartapp.com URL.
    const noMirrorRes = await Effect.runPromise(
      replayRecordedRun({
        definition: VINPLUS_SOURCE,
        recording: { source: "vinplus", day: DAY, runId: "vinplus-7yards-no-mirror", pages },
        wrapFetch,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(noMirrorRes.finalOutcome)).toBe(true);
    expect(
      noMirrorRes.vehicles.some((e) => e.vehicle.imageUrl?.includes("yardsmartapp.com") === true),
    ).toBe(false);
  }, 30_000);

  test("rejects both records when the same stock conflicts across separate search queries", async () => {
    const ryansYard = {
      code: "ryans",
      name: "Ryan's Pick-A-Part",
      operator: "Ryan's Pick-A-Part",
      address: "9309 Hubbell Street",
      city: "Detroit",
      state: "MI",
      stateName: "Michigan",
      postalCode: "48228",
      phone: null,
      email: null,
      lat: 42.363251568324,
      lng: -83.187495433027,
      websiteUrl: `${VINPLUS_APP_ORIGIN}/parts/ryans`,
      service: YardService.resolve("vinplus", "ryans"),
      initialMinimumCount: 1,
    };

    const headRequests: string[] = [];

    const source = createVinplusApiOnlySource({
      source: "vinplus",
      baseUrl: VINPLUS_APP_ORIGIN,
      yards: [
        {
          operatorId: "ryan_s_pick_a_part",
          vendorName: "Ryan's Pick-A-Part",
          stockPattern: /^STK\d{6}$/u,
          appUrl: `${VINPLUS_APP_ORIGIN}/parts/ryans`,
          configUrl: `${VINPLUS_API}/api/yard-info/ryan_s_pick_a_part`,
          requireVinCheckDigit: true,
          photoPolicy: {
            kind: "head-check",
            validateUrl: (raw, stock) =>
              raw?.trim() === `https://usautosupplymi.com/inventory-photos/${stock}.jpg`
                ? raw.trim()
                : null,
          },
          yard: ryansYard,
        },
      ],
    });

    const conflictVin1995 = validVin("1GCEC14Z", "SZ207449");
    const conflictVin2005 = validVin("1GCEC14Z", "57207449");
    const cleanVin1995 = validVin("1FAHP3FN", "AW100001");
    const cleanVin2005 = validVin("1FAHP3FN", "AW200002");

    // Populate 60 prior cars in 1995 and 60 in 2005 so planner emits two separate year bins
    // ([1886..2004] and [2005..2100]), forcing STK231485 into two distinct search queries.
    const priorVehicles: CensusVehicle[] = [];

    for (let i = 1; i <= 60; i += 1) {
      priorVehicles.push({
        source: "vinplus",
        vin: validVin("1FAHP3FN", `BW${String(i).padStart(6, "0")}`),
        year: 1995,
        make: "Ford",
        model: "FOCUS",
        color: null,
        stockNumber: `STK10${String(i).padStart(4, "0")}`,
        imageUrl: null,
        availableDate: "2026-12-20",
        locationCode: "ryans",
        locationName: ryansYard.name,
        locationCity: ryansYard.city,
        state: ryansYard.stateName,
        stateAbbr: ryansYard.state,
        lat: ryansYard.lat,
        lng: ryansYard.lng,
        section: null,
        row: null,
        space: null,
        detailsUrl: ryansYard.websiteUrl,
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      });
    }

    for (let i = 61; i <= 120; i += 1) {
      priorVehicles.push({
        source: "vinplus",
        vin: validVin("1FAHP3FN", `BW${String(i).padStart(6, "0")}`),
        year: 2005,
        make: "Ford",
        model: "FOCUS",
        color: null,
        stockNumber: `STK20${String(i).padStart(4, "0")}`,
        imageUrl: null,
        availableDate: "2026-12-20",
        locationCode: "ryans",
        locationName: ryansYard.name,
        locationCity: ryansYard.city,
        state: ryansYard.stateName,
        stateAbbr: ryansYard.state,
        lat: ryansYard.lat,
        lng: ryansYard.lng,
        section: null,
        row: null,
        space: null,
        detailsUrl: ryansYard.websiteUrl,
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      });
    }

    const rows = [
      {
        stock: "STK231485",
        year: 1995,
        vin: conflictVin1995,
        make: "CHEVROLET",
        model: "GMT-400",
        imageUrl: "https://usautosupplymi.com/inventory-photos/STK231485.jpg",
      },
      {
        stock: "STK231485",
        year: 2005,
        vin: conflictVin2005,
        make: "CHEVROLET",
        model: "SILVERADO",
        imageUrl: "https://usautosupplymi.com/inventory-photos/STK231485.jpg",
      },
      {
        stock: "STK231001",
        year: 1995,
        vin: cleanVin1995,
        make: "FORD",
        model: "FOCUS",
        imageUrl: null,
      },
      {
        stock: "STK231002",
        year: 2005,
        vin: cleanVin2005,
        make: "FORD",
        model: "FOCUS",
        imageUrl: null,
      },
    ] as const;

    let searchQueries = 0;

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: {
          source: "vinplus",
          day: DAY,
          runId: "vinplus-cross-query-conflict",
          pages: [makeConfigPage("ryan_s_pick_a_part")],
        },
        priorState: {
          priorCountsByYard: new Map([["ryans", priorVehicles.length]]),
          priorVehiclesByYard: new Map([["ryans", priorVehicles]]),
        },
        wrapFetch: (baseFetch) => async (input, init) => {
          const url = input instanceof URL ? input.href : input;

          if (url.startsWith("https://usautosupplymi.com/inventory-photos/")) {
            headRequests.push(url);

            return new Response(null, { status: 200, headers: { "content-type": "image/jpeg" } });
          }

          if (url !== VINPLUS_SEARCH_URL) return baseFetch(input, init);
          searchQueries += 1;

          const body = decodeSearchReq(String(init?.body ?? "{}"));

          const matched = rows.filter(
            (r) =>
              (body.year_min === null || r.year >= body.year_min) &&
              (body.year_max === null || r.year <= body.year_max),
          );

          return new Response(
            JSON.stringify({
              success: true,
              match_count: matched.length,
              matches: matched.map((r) => ({
                stock: r.stock,
                year: r.year,
                yardLocation: ryansYard.name,
                sourceSystem: "crush",
                vin: r.vin,
                make: r.make,
                model: r.model,
                dateAdded: "2026-12-26T09:00:00.000",
                imageUrl: r.imageUrl,
              })),
              search_criteria: {
                yard_id: body.yard_id,
                year_min: body.year_min,
                year_max: body.year_max,
                make: body.make,
                model: body.model,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      }),
    );

    expect(searchQueries).toBeGreaterThanOrEqual(2);
    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    const emittedVins = result.vehicles.map((e) => e.vehicle.vin);
    expect(emittedVins).toContain(cleanVin1995);
    expect(emittedVins).toContain(cleanVin2005);
    expect(emittedVins).not.toContain(conflictVin1995);
    expect(emittedVins).not.toContain(conflictVin2005);
    expect(result.vehicles.some((e) => e.vehicle.stockNumber === "STK231485")).toBe(false);
    expect(headRequests).toEqual([]);
    expect(
      result.rejectedDetails.some(
        (d) =>
          d.context?.stockNumber === "STK231485" &&
          d.vin === null &&
          d.reason.includes("across queries"),
      ),
    ).toBe(true);
  });

  test("treats HEAD photo-check failures (500, 403, 429, socket error, 200 text/html, stale cached 404) as non-fatal misses and skips HEAD on invalid-VIN stocks", async () => {
    const usAutoYard = {
      code: "sterling-heights",
      name: "US Auto Supply of Sterling Heights",
      operator: "US Auto Supply of Sterling Heights",
      address: "7575 18 1/2 Mile Rd",
      city: "Sterling Heights",
      state: "MI",
      stateName: "Michigan",
      postalCode: "48314",
      phone: null,
      email: null,
      lat: 42.601893504252,
      lng: -83.036124488316,
      websiteUrl: `${VINPLUS_APP_ORIGIN}/parts/us-auto-supply`,
      service: YardService.resolve("vinplus", "sterling-heights"),
      initialMinimumCount: 1,
    };

    const source = createVinplusApiOnlySource({
      source: "vinplus",
      baseUrl: VINPLUS_APP_ORIGIN,
      yards: [
        {
          operatorId: "us_auto_supply",
          vendorName: "US Auto Supply",
          stockPattern: /^STK\d{6}$/u,
          appUrl: `${VINPLUS_APP_ORIGIN}/parts/us-auto-supply`,
          configUrl: `${VINPLUS_API}/api/yard-info/us_auto_supply`,
          requireVinCheckDigit: true,
          photoPolicy: {
            kind: "head-check",
            validateUrl: (raw, stock) =>
              raw?.trim() === `https://usautosupplymi.com/inventory-photos/${stock}.jpg`
                ? raw.trim()
                : null,
          },
          yard: usAutoYard,
        },
      ],
    });

    const okVin = validVin("1FAHP3FN", "AW200001");
    const err500Vin = validVin("1FAHP3FN", "AW200002");
    const err403Vin = validVin("1FAHP3FN", "AW200003");
    const err429Vin = validVin("1FAHP3FN", "AW200004");
    const errSockVin = validVin("1FAHP3FN", "AW200005");
    const errHtmlVin = validVin("1FAHP3FN", "AW200006");
    const errStale404Vin = validVin("1FAHP3FN", "AW200007");
    const fresh404Vin = validVin("1FAHP3FN", "AW200008");
    const badCheckGood = validVin("1FAHP3FN", "AW200009");
    const badCheckVin = `${badCheckGood.slice(0, 8)}${badCheckGood[8] === "0" ? "1" : "0"}${badCheckGood.slice(9)}`;

    const rows = [
      { stock: "STK200001", vin: okVin },
      { stock: "STK200002", vin: err500Vin },
      { stock: "STK200003", vin: err403Vin },
      { stock: "STK200004", vin: err429Vin },
      { stock: "STK200005", vin: errSockVin },
      { stock: "STK200006", vin: errHtmlVin },
      { stock: "STK200007", vin: errStale404Vin },
      { stock: "STK200008", vin: fresh404Vin },
      { stock: "STK200009", vin: badCheckVin },
      { stock: "STK200010", vin: "SHORT123" },
    ] as const;

    const headUrls: string[] = [];

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: {
          source: "vinplus",
          day: DAY,
          runId: "vinplus-head-non-fatal",
          pages: [makeConfigPage("us_auto_supply")],
        },
        wrapFetch: (baseFetch) => async (input, init) => {
          const url = input instanceof URL ? input.href : input;

          if (url.startsWith("https://usautosupplymi.com/inventory-photos/")) {
            headUrls.push(url);

            if (url.endsWith("/STK200001.jpg")) {
              return new Response(null, {
                status: 200,
                headers: { "content-type": "image/jpeg", "cf-cache-status": "HIT", age: "86400" },
              });
            }

            if (url.endsWith("/STK200002.jpg")) {
              return new Response("internal error", { status: 500 });
            }

            if (url.endsWith("/STK200003.jpg")) {
              return new Response("forbidden", { status: 403 });
            }

            if (url.endsWith("/STK200004.jpg")) {
              return new Response("too many requests", {
                status: 429,
                headers: { "retry-after": "120" },
              });
            }

            if (url.endsWith("/STK200005.jpg")) {
              throw new Error("ECONNRESET socket hang up");
            }

            if (url.endsWith("/STK200006.jpg")) {
              return new Response("<html>soft 404</html>", {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
              });
            }

            if (url.endsWith("/STK200007.jpg")) {
              return new Response("not found", {
                status: 404,
                headers: { "content-type": "text/html", "cf-cache-status": "HIT", age: "86400" },
              });
            }

            return new Response("not found", {
              status: 404,
              headers: { "content-type": "text/html", "cf-cache-status": "BYPASS" },
            });
          }

          if (url !== VINPLUS_SEARCH_URL) return baseFetch(input, init);
          const body = decodeSearchReq(String(init?.body ?? "{}"));

          return new Response(
            JSON.stringify({
              success: true,
              match_count: rows.length,
              matches: rows.map((r) => ({
                stock: r.stock,
                year: 2012,
                yardLocation: "US Auto Supply",
                sourceSystem: "crush",
                vin: r.vin,
                make: "FORD",
                model: "FOCUS",
                dateAdded: "2026-12-26T09:00:00.000",
                imageUrl: `https://usautosupplymi.com/inventory-photos/${r.stock}.jpg`,
              })),
              search_criteria: {
                yard_id: body.yard_id,
                year_min: body.year_min,
                year_max: body.year_max,
                make: body.make,
                model: body.model,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.deferCount).toBe(0);
    expect(result.retryLaterCount).toBe(0);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    expect(result.finalOutcome.outcomes).toHaveLength(1);
    const outcome = result.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    // Invalid-VIN stocks (STK200009 bad check digit, STK200010 short VIN) MUST NOT waste HEAD checks,
    // and must still be recorded as rejected.
    expect(headUrls).not.toContain("https://usautosupplymi.com/inventory-photos/STK200009.jpg");
    expect(headUrls).not.toContain("https://usautosupplymi.com/inventory-photos/STK200010.jpg");
    expect(headUrls).toHaveLength(8);
    expect(result.rejectedDetails.some((d) => d.context?.stockNumber === "STK200009")).toBe(true);
    expect(result.rejectedDetails.some((d) => d.context?.stockNumber === "STK200010")).toBe(true);

    // All 8 valid vehicles publish: STK200001 keeps its verified photo; the 6 failed HEAD checks
    // and 1 fresh 404 publish with imageUrl: null.
    const byStock = new Map(result.vehicles.map((e) => [e.vehicle.stockNumber, e.vehicle]));
    expect(byStock.size).toBe(8);
    expect(byStock.get("STK200001")?.imageUrl).toBe(
      "https://usautosupplymi.com/inventory-photos/STK200001.jpg",
    );

    for (const stock of [
      "STK200002",
      "STK200003",
      "STK200004",
      "STK200005",
      "STK200006",
      "STK200007",
      "STK200008",
    ]) {
      expect(byStock.get(stock)?.imageUrl).toBeNull();
    }

    // One summarized structured diagnostic warning covers all 6 failure classes (fresh 404 is not an error).
    const headWarnings = result.warnings.filter((w) => w.includes("HEAD photo-check misses"));
    expect(headWarnings).toHaveLength(1);
    const summary = headWarnings[0] ?? "";
    expect(summary).toContain("sterling-heights: 6 failed");
    expect(summary).toContain("http-500=1");
    expect(summary).toContain("http-403=1");
    expect(summary).toContain("rate-limited-429=1");
    expect(summary).toContain("network-error=1");
    expect(summary).toContain("bad-content-type=1");
    expect(summary).toContain("stale-cache-404=1");
  });

  test("never publishes an expired or cross-VIN mirrored photo when a Lubbock listing has no photo", async () => {
    const lubbockYard = {
      code: "lubbock",
      name: "Pick Ur Part",
      operator: "Pick Ur Part",
      address: "4125 E Slaton Rd",
      city: "Lubbock",
      state: "TX",
      stateName: "Texas",
      postalCode: "79404",
      phone: null,
      email: null,
      lat: 33.520132845259,
      lng: -101.780012462231,
      websiteUrl: `${VINPLUS_APP_ORIGIN}/parts/pick-ur-part`,
      service: YardService.resolve("vinplus", "lubbock"),
      initialMinimumCount: 1,
    };

    const source = createVinplusApiOnlySource({
      source: "vinplus",
      baseUrl: VINPLUS_APP_ORIGIN,
      yards: [
        {
          operatorId: "pick_ur_part",
          vendorName: "Lubbock",
          stockPattern: /^(?:X?PUP\d{1,12}|\d{12})$/u,
          appUrl: `${VINPLUS_APP_ORIGIN}/parts/pick-ur-part`,
          configUrl: `${VINPLUS_API}/api/yard-info/pick_ur_part`,
          requireVinCheckDigit: true,
          photoPolicy: {
            kind: "mirror",
            resolveMirror: (raw) => {
              if (raw === null) return null;
              const trimmed = raw.trim();

              return stableYardSmartPhotoUrl(trimmed) !== null ? { sourceUrl: trimmed } : null;
            },
          },
          yard: lubbockYard,
        },
      ],
    });

    const expiredSameVin = validVin("1FAHP3FN", "AW800001");
    const reusedStockOldVin = validVin("1FAHP3FN", "AW800002");
    const reusedStockNewVin = validVin("1FAHP3FN", "AW800003");
    const activeReuseVin = validVin("1FAHP3FN", "AW800004");

    const expiredPriorUrl = `https://junkyardindex.com/api/inventory-photos/m/2026-01/${SAMPLE_HASH}`;
    const freshPriorUrl = `https://junkyardindex.com/api/inventory-photos/m/2026-12/${SAMPLE_HASH}`;

    const makePrior = (vin: string, stockNumber: string, imageUrl: string): CensusVehicle => ({
      source: "vinplus",
      vin,
      year: 2015,
      make: "Ford",
      model: "FOCUS",
      color: null,
      stockNumber,
      imageUrl,
      availableDate: "2026-01-15",
      locationCode: "lubbock",
      locationName: lubbockYard.name,
      locationCity: lubbockYard.city,
      state: lubbockYard.stateName,
      stateAbbr: lubbockYard.state,
      lat: lubbockYard.lat,
      lng: lubbockYard.lng,
      section: null,
      row: "1",
      space: null,
      detailsUrl: lubbockYard.websiteUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });

    const mirror = createInMemoryPhotoMirror({
      appOrigin: "https://junkyardindex.com",
      fetchImpl: async () =>
        new Response(SAMPLE_JPEG, { status: 200, headers: { "content-type": "image/jpeg" } }),
    });

    const rows = [
      // (a) Same VIN with an 11-month-old mirrored URL, listing now has no photo -> MUST be null.
      { stock: "000000800001", vin: expiredSameVin, imageUrl: null },
      // (b) Reused stock number on a DIFFERENT VIN, listing has no photo -> MUST be null.
      { stock: "000000800002", vin: reusedStockNewVin, imageUrl: null },
      // Control: Same VIN with active YardSmart photo and recent mirrored URL -> still reuses without download.
      {
        stock: "000000800004",
        vin: activeReuseVin,
        imageUrl: "https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/tok/active.jpg",
      },
    ] as const;

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: {
          source: "vinplus",
          day: DAY,
          runId: "vinplus-lubbock-no-stale-or-cross-vin-photo",
          pages: [makeConfigPage("pick_ur_part")],
        },
        baseTimeMs: Date.parse("2026-12-27T06:00:00.000Z"),
        photoMirror: mirror,
        priorState: {
          priorCountsByYard: new Map([["lubbock", 3]]),
          priorVehiclesByYard: new Map([
            [
              "lubbock",
              [
                makePrior(expiredSameVin, "000000800001", expiredPriorUrl),
                makePrior(reusedStockOldVin, "000000800002", freshPriorUrl),
                makePrior(activeReuseVin, "000000800004", freshPriorUrl),
              ],
            ],
          ]),
        },
        wrapFetch: (baseFetch) => async (input, init) => {
          const url = input instanceof URL ? input.href : input;

          if (url !== VINPLUS_SEARCH_URL) return baseFetch(input, init);
          const body = decodeSearchReq(String(init?.body ?? "{}"));

          return new Response(
            JSON.stringify({
              success: true,
              match_count: rows.length,
              matches: rows.map((r) => ({
                stock: r.stock,
                year: 2015,
                yardLocation: "Lubbock",
                sourceSystem: "yardsmart",
                vin: r.vin,
                make: "FORD",
                model: "FOCUS",
                dateAdded: "2026-12-26T09:00:00.000-05:00",
                imageUrl: r.imageUrl,
              })),
              search_criteria: {
                yard_id: body.yard_id,
                year_min: body.year_min,
                year_max: body.year_max,
                make: body.make,
                model: body.model,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    const byVin = new Map(result.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));
    expect(byVin.get(expiredSameVin)?.imageUrl).toBeNull();
    expect(byVin.get(reusedStockNewVin)?.imageUrl).toBeNull();
    expect(byVin.get(activeReuseVin)?.imageUrl).toBe(freshPriorUrl);
    expect(mirror.downloadCount()).toBe(0);
  });

  test("HEAD photo-check circuit breaker short-circuits remaining checks for a yard after 5 consecutive timeouts", async () => {
    const usAutoYard = {
      code: "sterling-heights",
      name: "US Auto Supply of Sterling Heights",
      operator: "US Auto Supply of Sterling Heights",
      address: "7575 18 1/2 Mile Rd",
      city: "Sterling Heights",
      state: "MI",
      stateName: "Michigan",
      postalCode: "48314",
      phone: null,
      email: null,
      lat: 42.601893504252,
      lng: -83.036124488316,
      websiteUrl: `${VINPLUS_APP_ORIGIN}/parts/us-auto-supply`,
      service: YardService.resolve("vinplus", "sterling-heights"),
      initialMinimumCount: 1,
    };

    const source = createVinplusApiOnlySource({
      source: "vinplus",
      baseUrl: VINPLUS_APP_ORIGIN,
      yards: [
        {
          operatorId: "us_auto_supply",
          vendorName: "US Auto Supply",
          stockPattern: /^STK\d{6}$/u,
          appUrl: `${VINPLUS_APP_ORIGIN}/parts/us-auto-supply`,
          configUrl: `${VINPLUS_API}/api/yard-info/us_auto_supply`,
          requireVinCheckDigit: true,
          photoPolicy: {
            kind: "head-check",
            validateUrl: (raw, stock) =>
              raw?.trim() === `https://usautosupplymi.com/inventory-photos/${stock}.jpg`
                ? raw.trim()
                : null,
          },
          yard: usAutoYard,
        },
      ],
    });

    const TOTAL_CARS = 12;

    const rows = Array.from({ length: TOTAL_CARS }, (_, idx) => ({
      stock: `STK3000${String(idx + 1).padStart(2, "0")}`,
      vin: validVin("1FAHP3FN", `AW3000${String(idx + 1).padStart(2, "0")}`),
    }));

    const configPage = makeConfigPage("us_auto_supply");
    const headAttemptedUrls: string[] = [];

    const baseHttp = createHttpTransportAdapter(async (input, init) => {
      const url = input instanceof URL ? input.href : input;

      if (url === configPage.envelope.request.url) {
        return new Response(configPage.bodyText, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url === VINPLUS_SEARCH_URL) {
        const body = decodeSearchReq(String(init?.body ?? "{}"));

        return new Response(
          JSON.stringify({
            success: true,
            match_count: rows.length,
            matches: rows.map((r) => ({
              stock: r.stock,
              year: 2015,
              yardLocation: "US Auto Supply",
              sourceSystem: "crush",
              vin: r.vin,
              make: "FORD",
              model: "FOCUS",
              dateAdded: "2026-12-26T09:00:00.000",
              imageUrl: `https://usautosupplymi.com/inventory-photos/${r.stock}.jpg`,
            })),
            search_criteria: {
              yard_id: body.yard_id,
              year_min: body.year_min,
              year_max: body.year_max,
              make: body.make,
              model: body.model,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      throw new Error(`Unexpected URL ${url}`);
    });

    const timeoutHeadAdapter: TransportAdapter = {
      kind: "proxy",
      name: "timeout-head-proxy",
      send: (req) => {
        if (req.method === "HEAD") {
          headAttemptedUrls.push(req.url);

          return Effect.fail(
            TransportFailure.Timeout({
              url: req.url,
              detail: `Timed out after ${req.timeoutMs} ms.`,
            }),
          );
        }

        return baseHttp.send(req);
      },
    };

    const transports: TransportRegistry = {
      adapters: new Map<TransportKind, TransportAdapter>([["proxy", timeoutHeadAdapter]]),
    };

    const partStore = createInMemoryPartStore();
    let clockMs = Date.parse("2026-12-27T06:00:00.000Z");
    let cursor: EngineCursorEnvelope | null = null;
    let finalOutcome: ChunkRunOutcome | null = null;
    const warnings: string[] = [];

    for (let chunk = 0; chunk < 10; chunk += 1) {
      const outcome: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: source,
          day: DAY,
          runId: "vinplus-head-circuit-breaker",
          cursor: cursor === null ? null : structuredClone(cursor),
          partStore,
          transports,
          now: () => clockMs,
          sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
          onWarning: (w) => void warnings.push(w),
        }),
      );

      if (ChunkRunOutcome.$is("Continue")(outcome)) {
        cursor = outcome.cursor;
        continue;
      }

      finalOutcome = outcome;
      break;
    }

    expect(finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);

    if (finalOutcome === null || !ChunkRunOutcome.$is("Complete")(finalOutcome)) return;

    const yardOutcome = finalOutcome.outcomes[0];
    expect(yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome)).toBe(
      true,
    );

    // Only 5 HEAD requests were sent; remaining 7 were short-circuited without HTTP I/O.
    expect(headAttemptedUrls).toHaveLength(ENGINE_LIMITS.photoCircuitBreakerThreshold);

    const vehicles = (
      await Promise.all(
        finalOutcome.vehicleParts.map((ref) =>
          Effect.runPromise(EngineProgress.readVehiclePart(partStore, ref)),
        ),
      )
    ).flat();

    expect(vehicles).toHaveLength(TOTAL_CARS);
    expect(vehicles.every((e) => e.vehicle.imageUrl === null)).toBe(true);

    const circuitWarnings = warnings.filter((w) =>
      w.includes("Photo HEAD circuit breaker tripped for sterling-heights"),
    );

    expect(circuitWarnings).toHaveLength(1);
    expect(circuitWarnings[0]).toContain("5 consecutive timeouts/transport errors");
  });

  test.each([
    ["HTTP 429", 429],
    ["HTTP 503", 503],
  ] as const)(
    "HEAD photo-check circuit breaker trips after 5 consecutive %s responses",
    async (_label, status) => {
      const usAutoYard = {
        code: "sterling-heights",
        name: "US Auto Supply of Sterling Heights",
        operator: "US Auto Supply of Sterling Heights",
        address: "7575 18 1/2 Mile Rd",
        city: "Sterling Heights",
        state: "MI",
        stateName: "Michigan",
        postalCode: "48314",
        phone: null,
        email: null,
        lat: 42.601893504252,
        lng: -83.036124488316,
        websiteUrl: `${VINPLUS_APP_ORIGIN}/parts/us-auto-supply`,
        service: YardService.resolve("vinplus", "sterling-heights"),
        initialMinimumCount: 1,
      };

      const source = createVinplusApiOnlySource({
        source: "vinplus",
        baseUrl: VINPLUS_APP_ORIGIN,
        yards: [
          {
            operatorId: "us_auto_supply",
            vendorName: "US Auto Supply",
            stockPattern: /^STK\d{6}$/u,
            appUrl: `${VINPLUS_APP_ORIGIN}/parts/us-auto-supply`,
            configUrl: `${VINPLUS_API}/api/yard-info/us_auto_supply`,
            requireVinCheckDigit: true,
            photoPolicy: {
              kind: "head-check",
              validateUrl: (raw, stock) =>
                raw?.trim() === `https://usautosupplymi.com/inventory-photos/${stock}.jpg`
                  ? raw.trim()
                  : null,
            },
            yard: usAutoYard,
          },
        ],
      });

      const TOTAL_CARS = 12;

      const rows = Array.from({ length: TOTAL_CARS }, (_, idx) => ({
        stock: `STK4000${String(idx + 1).padStart(2, "0")}`,
        vin: validVin("1FAHP3FN", `AW4000${String(idx + 1).padStart(2, "0")}`),
      }));

      const headAttemptedUrls: string[] = [];

      const result = await Effect.runPromise(
        replayRecordedRun({
          definition: source,
          recording: {
            source: "vinplus",
            day: DAY,
            runId: `vinplus-head-circuit-${status}`,
            pages: [makeConfigPage("us_auto_supply")],
          },
          wrapFetch: (baseFetch) => async (input, init) => {
            const url = input instanceof URL ? input.href : input;

            if (url.startsWith("https://usautosupplymi.com/inventory-photos/")) {
              headAttemptedUrls.push(url);

              return new Response("upstream photo host unavailable", { status });
            }

            if (url !== VINPLUS_SEARCH_URL) return baseFetch(input, init);
            const body = decodeSearchReq(String(init?.body ?? "{}"));

            return new Response(
              JSON.stringify({
                success: true,
                match_count: rows.length,
                matches: rows.map((r) => ({
                  stock: r.stock,
                  year: 2015,
                  yardLocation: "US Auto Supply",
                  sourceSystem: "crush",
                  vin: r.vin,
                  make: "FORD",
                  model: "FOCUS",
                  dateAdded: "2026-12-26T09:00:00.000",
                  imageUrl: `https://usautosupplymi.com/inventory-photos/${r.stock}.jpg`,
                })),
                search_criteria: {
                  yard_id: body.yard_id,
                  year_min: body.year_min,
                  year_max: body.year_max,
                  make: body.make,
                  model: body.model,
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
      expect(result.deferCount).toBe(0);
      expect(headAttemptedUrls).toHaveLength(ENGINE_LIMITS.photoCircuitBreakerThreshold);
      expect(result.vehicles).toHaveLength(TOTAL_CARS);
      expect(result.vehicles.every((e) => e.vehicle.imageUrl === null)).toBe(true);
      expect(
        result.warnings.some((w) =>
          w.includes("Photo HEAD circuit breaker tripped for sterling-heights"),
        ),
      ).toBe(true);
    },
  );
});
