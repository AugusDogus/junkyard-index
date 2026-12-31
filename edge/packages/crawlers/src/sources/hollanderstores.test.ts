import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { EngineLimits } from "../engine/limits.ts";
import {
  Region,
  inventoryVinWithCheckDigit,
  type CensusVehicle,
  type IngestionDay,
  type PriorRunSnapshot,
} from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import {
  VPIC_DECODE_BATCH_URL,
  createHollanderStoresSource,
  type HollanderYardConfig,
} from "../platforms/hollanderstores.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { HOLLANDERSTORES_SOURCE, HOLLANDER_STORES_YARDS } from "./hollanderstores.ts";

const DAY: IngestionDay = "2026-12-27";

function syntheticValidVin(prefix8: string, suffix8: string): string {
  for (const check of "0123456789X") {
    const candidate = `${prefix8}${check}${suffix8}`;

    if (inventoryVinWithCheckDigit(candidate, "") === candidate) return candidate;
  }

  throw new Error(`No valid ISO 3779 check digit for ${prefix8}_${suffix8}.`);
}

function makePriorVehicle(
  yard: HollanderYardConfig,
  vin: string,
  stockNumber: string,
  availableDate: string,
): CensusVehicle {
  const origin = new URL(yard.storeUrl ?? yard.websiteUrl).origin;
  const stateName = Region.fromAbbr(yard.state)?.name ?? yard.state;

  return {
    source: "hollanderstores",
    vin,
    year: 2016,
    make: "Honda",
    model: "ACCORD",
    color: null,
    stockNumber,
    imageUrl: null,
    availableDate,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: stateName,
    stateAbbr: yard.state,
    lat: yard.lat,
    lng: yard.lng,
    section: null,
    row: null,
    space: null,
    detailsUrl: `${origin}/VehicleDealerShowParts/${yard.tenant}/9001`,
    partsUrl: `${origin}/VehicleDealerShowParts/${yard.tenant}/9001`,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}

describe("Hollander Stores 72-yard source module", () => {
  test("registers all 72 unique yards with valid regions, known YardService, single-read card POSTs, and valid limits", async () => {
    expect(HOLLANDER_STORES_YARDS).toHaveLength(72);
    expect(HOLLANDERSTORES_SOURCE.source).toBe("hollanderstores");
    expect(HOLLANDERSTORES_SOURCE.yards.kind).toBe("static");

    const codes = new Set(HOLLANDER_STORES_YARDS.map((y) => y.code));
    const tenants = new Set(HOLLANDER_STORES_YARDS.map((y) => y.tenant));
    expect(codes.size).toBe(72);
    expect(tenants.size).toBe(72);
    expect(codes.has("strickerauto")).toBe(true);
    expect(codes.has("riteway")).toBe(true);
    expect(codes.has("vatchers")).toBe(true);

    if (HOLLANDERSTORES_SOURCE.yards.kind === "static") {
      expect(HOLLANDERSTORES_SOURCE.yards.yards).toHaveLength(72);

      for (const y of HOLLANDERSTORES_SOURCE.yards.yards) {
        expect(y.stateName.length).toBeGreaterThan(0);
        expect(y.service.kind).not.toBe("unknown");
      }

      const vatchers = HOLLANDERSTORES_SOURCE.yards.yards.find((y) => y.code === "vatchers");
      expect(vatchers?.state).toBe("NL");
      expect(vatchers?.stateName).toBe("Newfoundland and Labrador");
    }

    const limits = await Effect.runPromise(
      EngineLimits.resolve(
        HOLLANDERSTORES_SOURCE.site.limits,
        HOLLANDERSTORES_SOURCE.site.sharedOriginGroup,
      ),
    );

    expect(limits.requestTimeoutMs).toBe(120_000);
    expect(limits.maxBodyBytes).toBe(50 * 1024 * 1024);

    const started = HOLLANDERSTORES_SOURCE.start();
    expect(started.pages).toHaveLength(72);

    const milfordPage = started.pages.find((page) => page.yardCode === "milfordmotorsus");
    expect(milfordPage?.url).toBe("https://milfordparts.hollanderstores.com/VehicleDealerSearch");

    for (const page of started.pages) {
      expect(page.method).toBe("POST");
      expect(page.body).toBe("hdnChangeDisplay=card");
      expect(page.followRedirects).toBe(false);
      expect(page.streamBody).toBe(true);
      expect(page.yardCode).toBeTruthy();
      expect(page.url.endsWith("/VehicleDealerSearch")).toBe(true);
    }
  });

  test("replays US + Canadian yards from HOLLANDER_STORES_YARDS in single-read mode with card-variant photos and vPIC batching", async () => {
    const selected = HOLLANDER_STORES_YARDS.filter(
      (y) => y.code === "leblancsauto" || y.code === "vatchers" || y.code === "riteway",
    ).map((y) => ({ ...y, minimum: 1 }));

    expect(selected).toHaveLength(3);

    const subsetSource = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: selected,
    });

    const pages: RecordedPageEntry[] = [
      {
        envelope: {
          version: 1,
          source: "hollanderstores",
          day: DAY,
          runId: "hs-multi-yard",
          request: {
            method: "POST",
            url: "https://leblancsauto.hollanderstores.com/VehicleDealerSearch",
            requestBody: "hdnChangeDisplay=card",
          },
          response: {
            status: 200,
            finalUrl: "https://leblancsauto.hollanderstores.com/VehicleDealerSearch",
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        },
        bodyText: [
          "<!doctype html><html><body>",
          '<a class="hpdcLogo">LeBlanc\'s Auto</a>',
          "<p>Showing 2 Vehicles in Inventory</p>",
          '<div class="individualPartHolder">',
          "  <span> &#39;14 HONDA ACCORD </span>",
          '  <img src="https://d1vnbry5hm94g5.cloudfront.net/QV/CK/HK/QK/R-T.jpg" />',
          "  <li>VIN 1HGCR2F54EA012026</li><li>Stock# L1</li>",
          '  <a href="/VehicleDealerShowParts/4573/11">Parts</a>',
          "</div>",
          '<div class="individualPartHolder">',
          "  <span> &#39;19  CIVIC </span>",
          '  <img src="/Images/ImageNotAvailable_lessOld.png" />',
          "  <li>VIN 19XFC2F69KE019875</li><li>Stock# L2</li>",
          '  <a href="/VehicleDealerShowParts/4573/12">Parts</a>',
          "</div>",
          "</body></html>",
        ].join("\n"),
      },
      {
        envelope: {
          version: 1,
          source: "hollanderstores",
          day: DAY,
          runId: "hs-multi-yard",
          request: {
            method: "POST",
            url: "https://vatchers.hollanderstores.com/VehicleDealerSearch",
            requestBody: "hdnChangeDisplay=card",
          },
          response: {
            status: 200,
            finalUrl: "https://vatchers.hollanderstores.com/VehicleDealerSearch",
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        },
        bodyText: [
          "<!doctype html><html><body>",
          '<a class="hpdcLogo">Vatchers Used Parts</a>',
          "<p>Showing 1 Vehicles in Inventory</p>",
          '<div class="individualPartHolder">',
          "  <span> &#39;18 ACURA MDX </span>",
          '  <img src="https://d1vnbry5hm94g5.cloudfront.net/MB/6E/XU/UU/6-T.jpg" />',
          "  <li>VIN 5J8YD3H36JL001078</li><li>Stock# V1</li>",
          '  <a href="/VehicleDealerShowParts/4081/21">Parts</a>',
          "</div>",
          "</body></html>",
        ].join("\n"),
      },
      {
        envelope: {
          version: 1,
          source: "hollanderstores",
          day: DAY,
          runId: "hs-multi-yard",
          request: {
            method: "POST",
            url: "https://riteway.hollanderstores.com/VehicleDealerSearch",
            requestBody: "hdnChangeDisplay=card",
          },
          response: {
            status: 200,
            finalUrl: "https://riteway.hollanderstores.com/VehicleDealerSearch",
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        },
        bodyText: [
          "<!doctype html><html><body>",
          '<a class="hpdcLogo">Riteway Auto Salvage</a>',
          "<p>Showing 1 Vehicles in Inventory</p>",
          '<div class="individualPartHolder">',
          "  <span> &#39;16 FORD F150 </span>",
          "  <li>VIN 1FTMF1C80GKD86179</li><li>Stock# R1</li>",
          '  <a href="/VehicleDealerShowParts/2128/31">Parts</a>',
          "</div>",
          "</body></html>",
        ].join("\n"),
      },
      {
        envelope: {
          version: 1,
          source: "hollanderstores",
          day: DAY,
          runId: "hs-multi-yard",
          request: {
            method: "POST",
            url: VPIC_DECODE_BATCH_URL,
            requestBody: new URLSearchParams({
              format: "json",
              data: "19XFC2F69KE019875",
            }).toString(),
          },
          response: {
            status: 200,
            finalUrl: VPIC_DECODE_BATCH_URL,
            headers: { "content-type": "application/json; charset=utf-8" },
          },
        },
        bodyText: JSON.stringify({
          Count: 1,
          Results: [{ VIN: "19XFC2F69KE019875", Make: "HONDA", ErrorCode: "0" }],
        }),
      },
    ];

    const recording: RecordedRun = {
      source: "hollanderstores",
      day: DAY,
      runId: "hs-multi-yard",
      pages,
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: subsetSource, recording }));
    expect(res.requestsServed).toBe(4);
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    expect(res.finalOutcome.outcomes).toHaveLength(3);

    for (const o of res.finalOutcome.outcomes) {
      expect(VerifiedYardOutcomes.$is("AcceptedYard")(o)).toBe(true);
    }

    const byVin = new Map(res.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));
    expect(byVin.size).toBe(4);

    // Card-variant thumbnail preserved on hollanderstores (-T.jpg)
    expect(byVin.get("1HGCR2F54EA012026")?.imageUrl).toBe(
      "https://d1vnbry5hm94g5.cloudfront.net/QV/CK/HK/QK/R-T.jpg",
    );
    expect(byVin.get("19XFC2F69KE019875")?.imageUrl).toBeNull();
    expect(byVin.get("5J8YD3H36JL001078")?.state).toBe("Newfoundland and Labrador");
    expect(byVin.get("1FTMF1C80GKD86179")?.state).toBe("Alabama");
  });

  test("isolates a single yard returning HTTP 302 across all 72 yards without restarting the source", async () => {
    const all72 = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: HOLLANDER_STORES_YARDS.map((y) => ({ ...y, minimum: 1 })),
    });

    const priorCountsByYard = new Map<string, number>();
    const priorVehiclesByYard = new Map<string, readonly CensusVehicle[]>();
    const expectedFreshVinByYard = new Map<string, string>();
    const pages: RecordedPageEntry[] = [];

    for (const [idx, yard] of HOLLANDER_STORES_YARDS.entries()) {
      const origin = new URL(yard.storeUrl ?? yard.websiteUrl).origin;
      const searchUrl = `${origin}/VehicleDealerSearch`;
      const seq = String(idx + 1).padStart(3, "0");

      if (yard.code === "a1nm") {
        const priorCars = [
          makePriorVehicle(
            yard,
            syntheticValidVin("1HGCR2F5", `EA100${seq}`),
            "A1-OLD-1",
            "2026-12-20",
          ),
          makePriorVehicle(
            yard,
            syntheticValidVin("1HGCR2F5", `EA200${seq}`),
            "A1-OLD-2",
            "2026-12-20",
          ),
        ];

        priorCountsByYard.set(yard.code, priorCars.length);
        priorVehiclesByYard.set(yard.code, priorCars);
        pages.push({
          envelope: {
            version: 1,
            source: "hollanderstores",
            day: DAY,
            runId: "hs-single-yard-302",
            request: { method: "POST", url: searchUrl, requestBody: "hdnChangeDisplay=card" },
            response: {
              status: 302,
              finalUrl: searchUrl,
              headers: {
                location: "https://a1nm.hollanderstores.com/Error",
                "content-type": "text/html; charset=utf-8",
              },
            },
          },
          bodyText: "",
        });
        continue;
      }

      const priorCar = makePriorVehicle(
        yard,
        syntheticValidVin("1HGCR2F5", `EA300${seq}`),
        `OLD-${seq}`,
        "2026-12-20",
      );

      priorCountsByYard.set(yard.code, 1);
      priorVehiclesByYard.set(yard.code, [priorCar]);

      const freshVin = syntheticValidVin("19XFC2F6", `KE400${seq}`);
      expectedFreshVinByYard.set(yard.code, freshVin);

      pages.push({
        envelope: {
          version: 1,
          source: "hollanderstores",
          day: DAY,
          runId: "hs-single-yard-302",
          request: { method: "POST", url: searchUrl, requestBody: "hdnChangeDisplay=card" },
          response: {
            status: 200,
            finalUrl: searchUrl,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        },
        bodyText: [
          "<!doctype html><html><body>",
          `<a class="hpdcLogo">${yard.logo}</a>`,
          "<p>Showing 1 Vehicles in Inventory</p>",
          '<div class="individualPartHolder">',
          "  <span> &#39;19 HONDA CIVIC </span>",
          `  <li>VIN ${freshVin}</li><li>Stock# NEW-${seq}</li>`,
          `  <a href="/VehicleDealerShowParts/${yard.tenant}/${idx + 100}">Parts</a>`,
          "</div>",
          "</body></html>",
        ].join("\n"),
      });
    }

    const priorState: PriorRunSnapshot = {
      priorCountsByYard,
      priorVehiclesByYard,
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: all72,
        recording: {
          source: "hollanderstores",
          day: DAY,
          runId: "hs-single-yard-302",
          pages,
        },
        priorState,
      }),
    );

    // Every one of the 72 yards is requested exactly once: a1nm's 302 is neither followed nor retried.
    expect(res.requestsServed).toBe(72);
    expect(res.chunksExecuted).toBe(2);
    expect(res.totalRestartsFromExpiry).toBe(0);
    expect(res.retryLaterCount).toBe(0);
    expect(res.deferCount).toBe(0);
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    expect(res.finalOutcome.outcomes).toHaveLength(72);

    const keptYards = res.finalOutcome.outcomes.filter((o) =>
      VerifiedYardOutcomes.$is("KeptYard")(o),
    );

    const acceptedYards = res.finalOutcome.outcomes.filter((o) =>
      VerifiedYardOutcomes.$is("AcceptedYard")(o),
    );

    expect(keptYards).toHaveLength(1);
    expect(acceptedYards).toHaveLength(71);

    const kept = keptYards[0];
    expect(kept?.code).toBe("a1nm");
    expect(kept?.reason).toBe("transport-blocked");
    expect(kept?.detail).toContain("302");
    expect(kept?.detail).toContain("https://a1nm.hollanderstores.com/Error");
    expect(kept?.priorCount).toBe(2);
    expect(kept?.observedCount).toBeNull();

    // No fresh rows are emitted for a1nm so publication preserves a1nm's prior vehicles at their old date.
    expect(res.vehicles.filter((e) => e.vehicle.locationCode === "a1nm")).toHaveLength(0);
    expect(priorState.priorVehiclesByYard?.get("a1nm")?.map((v) => v.availableDate)).toEqual([
      "2026-12-20",
      "2026-12-20",
    ]);

    // All 71 healthy yards publish their fresh vehicles normally.
    expect(res.vehicles).toHaveLength(71);

    const publishedVinByYard = new Map(
      res.vehicles.map((e) => [e.vehicle.locationCode, e.vehicle.vin] as const),
    );

    for (const [yardCode, expectedVin] of expectedFreshVinByYard) {
      expect(publishedVinByYard.get(yardCode)).toBe(expectedVin);
    }
  });
});
