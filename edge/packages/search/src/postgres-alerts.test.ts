import { afterAll, beforeAll, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { ManagedRuntime } from "effect";
import { checkedSecond, records, seedInventory } from "../test/search-inventory.ts";
import { matchAlert } from "./alert-match.ts";

const db = ManagedRuntime.make(PgliteClient.layer());

beforeAll(() => db.runPromise(seedInventory), 30_000);

afterAll(() => db.dispose());

const all = {
  query: "",
  filters: {},
  hiddenSources: [],
  lastCheckedAtMs: null,
  checkedThroughMs: checkedSecond * 1000 + 999,
};

test("initial and incremental alert windows differ on backfills and honor whole-second bounds", async () => {
  const request = { ...all, filters: { makes: ["AUDI"] } };
  const initial = await db.runPromise(matchAlert(request));
  expect(initial.matchedCount).toBe(5);
  expect(initial.vehicles.map((v) => v.model).sort()).toEqual(["A8", "Q5", "S5", "SQ5", "SQ5"]);

  const bounded = await db.runPromise(
    matchAlert({ ...request, lastCheckedAtMs: checkedSecond * 1000 - 1 }),
  );

  expect(bounded.matchedCount).toBe(3);
  expect(bounded.vehicles.map((v) => v.model).sort()).toEqual(["S5", "SQ5", "SQ5"]);

  const checked = await db.runPromise(
    matchAlert({ ...request, lastCheckedAtMs: all.checkedThroughMs }),
  );

  expect(checked).toEqual({ matchedCount: 0, completion: { status: "complete" }, vehicles: [] });
});

test("alerts combine aliases, VIN positions, facets and reversed year bounds", async () => {
  const filters = {
    makes: [" Legacy Motors ", "Absent Make"],
    states: [" iowa "],
    colors: ["RED"],
    salvageYards: [" example yard "],
    minYear: 2018,
    maxYear: 2017,
    vinPattern: "1TEST00000000000[1-2]",
    yardTypes: ["full_service"] as const,
  };

  const result = await db.runPromise(matchAlert({ ...all, filters }));
  expect(result.matchedCount).toBe(1);
  expect(result.vehicles.map((r) => r.vin)).toEqual(["1TEST000000000001"]);

  const hidden = await db.runPromise(
    matchAlert({ ...all, filters, hiddenSources: ["ipullupull"] }),
  );

  expect(hidden.matchedCount).toBe(0);

  const wrongState = await db.runPromise(
    matchAlert({ ...all, filters: { ...filters, states: ["Nebraska"] } }),
  );

  expect(wrongState.matchedCount).toBe(0);

  const invalid = await db.runPromise(
    matchAlert({ ...all, filters: { vinPattern: "*".repeat(17) } }),
  );

  expect(invalid).toEqual({ matchedCount: 0, completion: { status: "complete" }, vehicles: [] });
});

test("alert counts include eligible matches beyond the ordered ten-vehicle preview", async () => {
  const result = await db.runPromise(
    matchAlert({
      ...all,
      query: "Camry",
      filters: { sources: ["pullnsave"], arrivalWindow: "24h" },
    }),
  );

  const expected = records
    .filter((r) => r.model === "Camry" && r.source === "pullnsave")
    .toSorted((a, b) => b.availableDateTs - a.availableDateTs || a.vin.localeCompare(b.vin));

  expect(result.matchedCount).toBe(expected.length);
  expect(result.vehicles.map((v) => v.vin)).toEqual(expected.slice(0, 10).map((r) => r.vin));
});
