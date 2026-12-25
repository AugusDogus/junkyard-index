import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import { VINPLUS_API, VINPLUS_TENANTS } from "./vinplus-configuration";
import { VinplusCursor } from "./vinplus-cursor";
import { streamVinplusInventory } from "./vinplus-connector";
import { readVinplusControl } from "./vinplus-client";
import { vinplusCensus } from "./vinplus-test-fixtures";
import {
  isDurableSourceCursorTerminal,
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
} from "./durable-source";
import { VehicleDestination } from "~/lib/vehicle-destination";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("complete frozen census replays through transport, chunking and durable checkpoints", async () => {
  const census = vinplusCensus();
  let yardIndex = 0,
    responseIndex = 0,
    callbacks = 0,
    yardCallbacks = 0,
    seenRequests = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const tenant = VINPLUS_TENANTS[yardIndex];
      const bodies = census[yardIndex];
      if (!tenant || !bodies)
        throw new Error("Unexpected extra network request");
      const url = String(input);
      expect([
        `https://vinplus.texnrewards.com/parts/${tenant.slug}`,
        VINPLUS_API + "/api/yard-info/" + tenant.yardId,
        VINPLUS_API +
          "/api/analytics/year-distribution?yard_id=" +
          tenant.yardId,
        VINPLUS_API + "/api/vehicle-groups",
        VINPLUS_API + "/searchVehicleHttp",
      ]).toContain(url);
      expect(init?.redirect).toBe("manual");
      const body = bodies[responseIndex];
      if (body === undefined) throw new Error("Missing frozen response");
      responseIndex++;
      seenRequests++;
      if (responseIndex === bodies.length) {
        yardIndex++;
        responseIndex = 0;
      }
      return new Response(body, {
        headers: {
          "Content-Type": url.startsWith("https://vinplus.texnrewards.com/")
            ? "text/html"
            : "application/json",
        },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  let cursor = VinplusCursor.initial();
  let warnings: string[] = [];
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamVinplusInventory({
        startCursor: cursor,
        maxPages: 16,
        readControl: (control) =>
          readVinplusControl(control, (effect) => effect),
        onBatch: (vehicles) =>
          Effect.sync(() => {
            callbacks++;
            expect(vehicles).toHaveLength(7_621);
            for (const vehicle of vehicles) {
              expect(VehicleDestination.resolve(vehicle).kind).toBe(
                vehicle.locationCode === "pocatello"
                  ? "unavailable"
                  : "manual-search",
              );
              expect(vehicle.lat).not.toBe(0);
              expect(vehicle.lng).not.toBe(0);
            }
          }),
        onYards: (yards) =>
          Effect.sync(() => {
            yardCallbacks++;
            expect(yards).toHaveLength(VINPLUS_TENANTS.length);
          }),
      }),
    );
    if (result.status === "complete") {
      warnings = result.warnings ?? [];
      expect(result.count).toBe(7_621);
      expect(result.observedVins).toHaveLength(48);
      expect(result.accounting).toEqual({
        recordsProcessed: 7_722,
        recordsRejected: 101,
        recordsExcluded: 0,
        duplicateVehicles: 0,
      });
    } else expect(result.warnings).toEqual([]);
    cursor = parseDurableSourceCursor(
      "vinplus",
      serializeDurableSourceCursor(result.cursor),
    );
    if (result.status === "paused") {
      expect(result.count).toBe(0);
      expect(result.observedVins).toEqual([]);
      expect(
        Object.values(result.accounting ?? {}).every((value) => value === 0),
      ).toBe(true);
      expect(callbacks).toBe(0);
      expect(yardCallbacks).toBe(0);
    }
  }
  expect(warnings).toHaveLength(1);
  expect(
    isDurableSourceCursorTerminal(
      "vinplus",
      serializeDurableSourceCursor(cursor),
    ),
  ).toBe(true);
  expect(warnings.join(" ")).toContain(
    "195 Used Auto Parts: 6 unreachable advertised vehicles / 1581",
  );
  expect(callbacks).toBe(1);
  expect(yardCallbacks).toBe(1);
  expect(seenRequests).toBe(census.flat().length);
}, 600_000);
