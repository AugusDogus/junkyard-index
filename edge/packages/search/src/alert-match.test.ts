import { expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect, Schema } from "effect";
import { checkedSecond, seedInventory } from "../test/search-inventory.ts";
import { alertCriteria, AlertRequest, matchAlertInSnapshot } from "./alert-match.ts";
import { alertVinGroups } from "./alert-vin-pattern.ts";
import { searchDashboard } from "./dashboard-search.ts";
import { savedSearchUrl } from "./saved-search.ts";
import { SearchUrl } from "./search-url.ts";

test("VIN sets use actual positions and skip forbidden characters in letter ranges", () => {
  expect(alertVinGroups("1[h-k]***************")).toEqual([["0:1"], ["1:H", "1:J", "1:K"]]);

  for (const bad of ["*", "*".repeat(17), "[]", "[7-A]", "[Z-A]", "[AB", "I", "[1-]"])
    expect(alertVinGroups(bad.padEnd(17, "*"))).toBeNull();
});

const vin = (number: number) => "1TEST0000" + String(number).padStart(8, "0");

test("alerts match the cars that /search shows for the same saved search", async () => {
  // Search still lists these, but an alert skips missing and not yet checked cars.
  const ineligible = [5, 6, 7].map(vin);

  const cases = [
    { query: "2017 audi", filters: {}, cars: [1, 2, 3, 4, 8] },
    { query: "'17 audi", filters: {}, cars: [1, 2, 3, 4, 8] },
    { query: "2016 audi", filters: {}, cars: [] },
    { query: "s5 OR q5", filters: {}, cars: [3, 4] },
    { query: '"Audi SQ5"', filters: {}, cars: [1] },
    { query: "audi -sq5", filters: {}, cars: [3, 4, 8] },
    { query: "1TEST00000000000[2-4]", filters: {}, cars: [2, 3, 4] },
    { query: "", filters: { expression: "make:Audi (S5 OR Q5)" }, cars: [3, 4] },
    { query: "", filters: { expression: "make:Audi year:<2017" }, cars: [] },
    { query: "", filters: { near: { lat: 41.9, lng: -93, radiusMiles: 50 } }, cars: [2] },
    { query: "sq5", filters: { near: { lat: 41, lng: -93, radiusMiles: 25 } }, cars: [1, 2, 3, 4] },
  ] as const;

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* seedInventory;

      for (const { query, filters, cars } of cases) {
        const request = yield* Schema.decodeUnknownEffect(AlertRequest)(
          {
            query,
            filters,
            hiddenSources: [],
            lastCheckedAtMs: null,
            checkedThroughMs: checkedSecond * 1000 + 999,
          },
          { onExcessProperty: "error" },
        );

        const alert = yield* matchAlertInSnapshot(request);
        const url = SearchUrl.format("", savedSearchUrl(query, filters));

        const page = yield* searchDashboard(new URLSearchParams(url), checkedSecond * 1000, {
          tier: "full",
          hiddenSources: [],
        });

        const shown = page.hits.map((hit) => String(hit.vin));
        const label = JSON.stringify({ query, filters });
        expect([label, alert.vehicles.map((v) => v.vin).sort()]).toEqual([label, cars.map(vin)]);
        expect(alert.matchedCount).toBe(cars.length);
        expect(shown.filter((v) => !ineligible.includes(v)).sort()).toEqual(cars.map(vin));
      }
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);

test("rejects malformed saved filters and searches that /search rejects", () => {
  const decode = Schema.decodeUnknownOption(AlertRequest, { onExcessProperty: "error" });

  const request = {
    query: "ford",
    filters: {},
    hiddenSources: [],
    lastCheckedAtMs: null,
    checkedThroughMs: 5000,
  };

  expect(decode(request)._tag).toBe("Some");

  for (const filters of [{ expression: "year:2004 OR make:ford" }, { near: {} }, { unknown: true }])
    expect(decode({ ...request, filters })._tag).toBe("None");

  for (const query of ['"ford', "ford OR", "1TEST*", "&&"])
    expect(Effect.runSync(Effect.flip(alertCriteria({ ...request, query })))._tag).toBe(
      "InvalidDashboardSearch",
    );
});
