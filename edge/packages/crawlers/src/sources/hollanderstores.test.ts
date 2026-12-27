import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { EngineLimits } from "../engine/limits.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import {
  VPIC_DECODE_BATCH_URL,
  createHollanderStoresSource,
} from "../platforms/hollanderstores.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { HOLLANDERSTORES_SOURCE, HOLLANDER_STORES_YARDS } from "./hollanderstores.ts";

const DAY: IngestionDay = "2026-12-27";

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

    for (const page of started.pages) {
      expect(page.method).toBe("POST");
      expect(page.body).toBe("hdnChangeDisplay=card");
      expect(page.streamBody).toBe(true);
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
});
