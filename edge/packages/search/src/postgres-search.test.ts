import { afterAll, beforeAll, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { Arbitrary, Effect, ManagedRuntime, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { checkedSecond, fixture, records, seedInventory } from "../test/search-inventory.ts";
import { matchAlert, matchAlertInSnapshot } from "./alert-match.ts";
import { searchDashboard, searchGuest } from "./dashboard-search.ts";
import { search, searchForBuyer, type SearchSpec } from "./search.ts";

const db = ManagedRuntime.make(PgliteClient.layer());

beforeAll(() => db.runPromise(seedInventory), 30_000);

afterAll(() => db.dispose());

const browse: SearchSpec = {
  terms: [],
  makes: [],
  models: [],
  yardNames: [],
  service: null,
  earliestArrival: null,
  minimumYear: null,
  maximumYear: null,
  page: 0,
  hitsPerPage: 1000,
};

const all = {
  query: "",
  filters: {},
  hiddenSources: [],
  lastCheckedAtMs: null,
  checkedThroughMs: checkedSecond * 1000 + 999,
};

test("excludes typo matches when exact matches exist and falls back to typos only when exact is empty", async () => {
  const exact = await db.runPromise(search({ ...browse, terms: ["audi", "sq5"] }));
  expect(exact.nbHits).toBe(2);
  expect(exact.hits.map((hit) => hit.vin)).toEqual(records.slice(0, 2).map((card) => card.vin));

  // With no exact match ("sq5x" has 0 exact hits), typo fallback rescues exact SQ5 via single-char deletion.
  const typo = await db.runPromise(search({ ...browse, terms: ["audi", "sq5x"] }));
  expect(typo.nbHits).toBe(2);
  expect(typo.hits.map((hit) => hit.vin).sort()).toEqual(
    records
      .slice(0, 2)
      .map((card) => card.vin)
      .sort(),
  );

  // "s5x" has no exact match and deletes to "s5" (interior), finding S5 via typo fallback.
  const interiorTypo = await db.runPromise(search({ ...browse, terms: ["audi", "s5x"] }));
  expect(interiorTypo.nbHits).toBe(1);
  expect(interiorTypo.hits.map((hit) => hit.vin)).toEqual([records[2]?.vin]);
});

test("multi-term pages retain the visible count after the last ranked vehicle", async () => {
  const access = { tier: "full", hiddenSources: ["allied"] } as const;
  const visible = records.slice(0, 2).filter((card) => card.source !== "allied");
  const terms = ["audi", "sq5"];

  for (const page of [0, 1, 2]) {
    const result = await db.runPromise(
      searchForBuyer(access, { ...browse, terms, page, hitsPerPage: 1 }),
    );

    expect(result.nbHits).toBe(visible.length);
    expect(result.hits.map((card) => card.vin)).toEqual(
      visible.slice(page, page + 1).map((card) => card.vin),
    );
  }
});

test("multi-model pages retain phrase rank, card fields and counts beyond the last hit", async () => {
  const terms = ["audi", "2017"];
  const ranked = await db.runPromise(search({ ...browse, terms }));
  const models = ["SQ5", "S5", "Q5", "sq5"];
  const expected = ranked.hits.filter((card) => models.includes(String(card.model)));

  expect(expected.length).toBeGreaterThan(2);

  for (const page of [0, 1, 2]) {
    expect(await db.runPromise(search({ ...browse, terms, models, page, hitsPerPage: 2 }))).toEqual(
      {
        nbHits: expected.length,
        hits: expected.slice(2 * page, 2 * page + 2),
      },
    );
  }
});

test("a repeated model-list search reads the current card after a listing update", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const spec = { ...browse, models: ["SQ5", "S5"] };
      const vin = "1TEST000000000001";

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SAVEPOINT model_card`;
          const before = yield* search(spec);
          const original = before.hits.find((hit) => hit.vin === vin);

          expect(original).toBeDefined();
          yield* sql`UPDATE search.vehicle SET card = card || '{"trim":"Updated trim"}'::jsonb WHERE vin = ${vin}`;
          const after = yield* search(spec);

          expect(after.nbHits).toBe(before.nbHits);
          expect(after.hits).toEqual(
            before.hits.map((hit) => (hit.vin === vin ? { ...hit, trim: "Updated trim" } : hit)),
          );
          yield* sql`ROLLBACK TO SAVEPOINT model_card`;
        }),
      );
    }),
  );
});

test("radius searches rank nearby cars before recency and preserve buyer exclusions", async () => {
  const spec = {
    ...browse,
    makes: ["Audi"],
    radius: { lat: 41.3, lng: -93, meters: 40000 },
    excludedSources: ["pullnsave"] as const,
  };

  const page = await db.runPromise(
    searchForBuyer({ tier: "full", hiddenSources: ["allied"] }, spec),
  );

  const near = await db.runPromise(search({ ...spec, radius: { ...spec.radius, meters: 5000 } }));

  expect(page.nbHits).toBe(6);
  expect(near.hits.map((hit) => hit.vin)).toEqual([records[1]?.vin]);
  expect(page.hits[0]?.vin).toBe(records[1]?.vin);
});

test("VIN prefixes and full VINs return only matching vehicles", async () => {
  const vin = "1TEST000000000001";

  for (const term of [vin.slice(0, 8), vin.slice(0, 16), vin, vin + "9"]) {
    const result = await db.runPromise(search({ ...browse, terms: [term.toLowerCase()] }));

    const expected = records
      .filter((r) => r.vin.startsWith(term))
      .map((r) => r.vin)
      .sort();

    expect(result.nbHits).toBe(expected.length);
    expect(result.hits.map((r) => r.vin).sort()).toEqual(expected);
  }
});

test("empty and count-only pages preserve the count before pagination", async () => {
  for (const spec of [
    { ...browse, hitsPerPage: 0 },
    { ...browse, page: 1000, hitsPerPage: 5 },
  ]) {
    expect(await db.runPromise(search(spec))).toEqual({ nbHits: records.length, hits: [] });
  }

  expect(await db.runPromise(search({ ...browse, models: ["Absent Model"] }))).toEqual({
    nbHits: 0,
    hits: [],
  });
});

test("buyer grants apply source exclusions before counting, sorting and paging", async () => {
  const ordered = records.toSorted(
    (a, b) =>
      b.arrivalDateKnown - a.arrivalDateKnown ||
      b.availableDateTs - a.availableDateTs ||
      a.vin.localeCompare(b.vin),
  );

  const base = await db.runPromise(search(browse));
  expect(base.nbHits).toBe(records.length);
  expect(base.hits.map((r) => r.vin)).toEqual(ordered.map((r) => r.vin));

  const free = await db.runPromise(
    searchForBuyer(
      { tier: "free", hiddenSources: ["allied"] },
      { ...browse, page: 5, hitsPerPage: 1 },
    ),
  );

  const shown = ordered.filter((r) => r.source !== "allied");
  expect(free.nbHits).toBe(shown.length);
  expect(free.hits.map((r) => r.vin)).toEqual(shown.slice(0, 24).map((r) => r.vin));

  const full = await db.runPromise(
    searchForBuyer({ tier: "full", hiddenSources: [] }, { ...browse, page: 1 }),
  );

  expect(full.nbHits).toBe(records.length);
  expect(full.hits.map((r) => r.vin)).toEqual(ordered.slice(100, 200).map((r) => r.vin));
});

test("newest buyer pages take descending VINs within each arrival tie", async () => {
  const visible = records
    .filter((row) => row.source !== "allied")
    .toSorted(
      (a, b) =>
        b.arrivalDateKnown - a.arrivalDateKnown ||
        b.availableDateTs - a.availableDateTs ||
        b.vin.localeCompare(a.vin),
    );

  const access = { tier: "lite", hiddenSources: ["allied"] } as const;

  for (const page of [0, 1]) {
    const result = await db.runPromise(
      searchForBuyer(access, { ...browse, sort: "newest", page, hitsPerPage: 24 }),
    );

    expect(result.nbHits).toBe(visible.length);
    expect(result.hits.map((row) => row.vin)).toEqual(
      visible.slice(page * 24, (page + 1) * 24).map((row) => row.vin),
    );
  }
});

test("buyer counts follow source visibility across receipt invalidation and missing receipts", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const access = { tier: "lite", hiddenSources: ["allied", "allied"] } as const;
      const count = searchForBuyer(access, { ...browse, hitsPerPage: 0 });
      const unfiltered = search({ ...browse, hitsPerPage: 0 });
      const visible = records.filter((card) => card.source !== "allied").length;

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SAVEPOINT buyer_counts`;
          expect(yield* count).toEqual({ nbHits: visible, hits: [] });
          expect(yield* unfiltered).toEqual({ nbHits: records.length, hits: [] });
          yield* sql`UPDATE search.default_count_receipt SET valid=false,groups=NULL`;
          yield* sql`DELETE FROM search.vehicle WHERE vin = (
            SELECT min(vin) FROM search.vehicle WHERE source != 'allied'
          )`;
          expect(yield* count).toEqual({ nbHits: visible - 1, hits: [] });
          expect(yield* unfiltered).toEqual({ nbHits: records.length - 1, hits: [] });
          yield* sql`DELETE FROM search.default_count_receipt`;
          expect(yield* count).toEqual({ nbHits: visible - 1, hits: [] });
          expect(yield* unfiltered).toEqual({ nbHits: records.length - 1, hits: [] });
          yield* sql`ROLLBACK TO SAVEPOINT buyer_counts`;
        }),
      );
    }),
  );
});

test("bounded years exclude unknown and out-of-range vehicles even with a valid count receipt", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const bounded = { ...browse, minimumYear: 1900, maximumYear: 2027, hitsPerPage: 0 };

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SAVEPOINT bounded_years`;
          expect((yield* search(bounded)).nbHits).toBe(records.length);

          for (const year of [null, 1899, 2028]) {
            yield* sql`UPDATE search.vehicle SET year=${year} WHERE vin='1TEST000000000001'`;
            expect((yield* search(bounded)).nbHits).toBe(records.length - 1);
          }

          yield* sql`ROLLBACK TO SAVEPOINT bounded_years`;
        }),
      );
    }),
  );
});

test("a single exact make word preserves the filtered count and paid page", async () => {
  const access = { tier: "lite", hiddenSources: ["allied"] } as const;
  const spec = { ...browse, makes: ["Toyota", "TOYOTA"], page: 1, hitsPerPage: 10 };
  const filtered = await db.runPromise(searchForBuyer(access, spec));
  expect(filtered.hits).toHaveLength(10);

  for (const makes of [spec.makes, ["Toyota", "Ford"]]) {
    const searched = await db.runPromise(
      searchForBuyer(access, { ...spec, makes, terms: ["toyota"] }),
    );

    expect(searched).toEqual(filtered);
  }
});

test("generated combinations of facets, year bounds and arrival dates preserve all eligible VINs", async () => {
  const generated = Arbitrary.schema(
    Schema.Struct({
      make: Schema.Boolean,
      model: Schema.Boolean,
      yard: Schema.Boolean,
      arrival: Schema.Boolean,
      low: Schema.Boolean,
      high: Schema.Boolean,
      service: Schema.NullOr(Schema.Literals(["self_service", "full_service"])),
      anchor: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: records.length - 1 })),
    }),
  );

  const result = await db.runPromise(
    Arbitrary.checkEffect(
      generated,
      (v) =>
        Effect.gen(function* () {
          const card = records.at(v.anchor);

          if (!card) return false;

          const spec = {
            ...browse,
            makes: v.make ? [card.make.toLowerCase()] : [],
            models: v.model ? [card.model.toLowerCase()] : [],
            yardNames: v.yard ? [card.locationName.toLowerCase()] : [],
            service: v.service,
            earliestArrival: v.arrival ? card.availableDateTs : null,
            minimumYear: v.low ? card.year : null,
            maximumYear: v.high ? card.year : null,
          };

          const expected = records.filter(
            (r) =>
              (!v.make || r.make === card.make) &&
              (!v.model || r.model === card.model) &&
              (!v.yard || r.locationName === card.locationName) &&
              (!v.arrival || r.availableDateTs >= card.availableDateTs) &&
              (!v.low || r.year >= card.year) &&
              (!v.high || r.year <= card.year) &&
              (v.service === null || r.yardTypes.includes(v.service)),
          );

          const hits = yield* search(spec);
          const vins = new Set(hits.hits.map((hit) => hit.vin));

          return (
            hits.nbHits === expected.length &&
            hits.hits.length === expected.length &&
            vins.size === expected.length &&
            expected.every((r) => vins.has(r.vin))
          );
        }),
      { runs: 100, seed: 665103 },
    ),
  );

  expect(result._tag).toBe("Passed");
});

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

test("arrival windows include both endpoints and exclude future arrivals", async () => {
  for (const [arrivalWindow, count] of [
    ["24h", 2],
    ["48h", 3],
    ["7d", 4],
  ] as const) {
    const result = await db.runPromise(
      matchAlert({ ...all, filters: { makes: ["Volvo"], arrivalWindow } }),
    );

    expect(result.matchedCount).toBe(count);
    expect(result.vehicles.map((r) => r.vin)).toEqual(
      Array.from({ length: count }, (_, i) => "1TEST0000" + String(301 + i).padStart(8, "0")),
    );
  }
});

test("guest search derives the cap, hides both counts and cards, and keeps free facet policy", async () => {
  const query = (raw: string) =>
    db.runPromise(searchGuest(new URLSearchParams(raw), checkedSecond * 1000, ["allied"]));

  const page = await query("yardTypes[]=all&sort=year-desc&makes[]=Toyota");
  const expected = records.filter((row) => row.source !== "allied");
  expect(page.nbHits).toBe(expected.length);
  expect(page.hits.length).toBe(24);
  expect(page.hits.every((row) => row.source !== "allied")).toBe(true);
  expect(page.hits.map((row) => row.year)).toEqual(
    expected
      .map((row) => row.year)
      .sort((a, b) => b - a)
      .slice(0, 24),
  );

  const params = new URLSearchParams({
    arrivalWindow: "24h",
    sources: "ipullupull",
    states: "Iowa",
    yardTypes: "all",
    q: "volvo",
  });

  expect((await query(params.toString())).hits.map((r) => r.vin)).toEqual(
    records.slice(9, 11).map((r) => r.vin),
  );
  expect((await query("yardTypes=all&q=15+ford")).nbHits).toBe(
    expected.filter((r) => r.year === 2015 && r.make === "Ford").length,
  );
  const vins = await query("yardTypes=all&q=1TEST***********2");
  expect(vins.nbHits).toBe(expected.filter((row) => row.vin.endsWith("2")).length);
  expect(vins.nbHits).toBeGreaterThan(0);
  expect(vins.hits.every((row) => String(row.vin).endsWith("2"))).toBe(true);
});

test("date- and year-sorted keywords preserve inventory, service counts and ties across the guest page boundary", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ANALYZE search.vehicle`;

      for (const make of ["Audi", "Ford", "Absent"]) {
        for (const yardTypes of ["all", "self_service", "full_service"] as const) {
          const matches = records.filter((row) => row.make === make && row.source !== "ipullupull");

          const shown = matches.filter(
            (row) => yardTypes === "all" || row.yardTypes.includes(yardTypes),
          );

          for (const sort of ["oldest", "newest", "year-asc", "year-desc"] as const) {
            const page = yield* searchGuest(
              new URLSearchParams({ q: make, yardTypes, sort }),
              checkedSecond * 1000,
              ["ipullupull"],
            );

            const direction = sort === "oldest" ? 1 : -1;
            const yearDirection = { oldest: 0, newest: 0, "year-asc": 1, "year-desc": -1 }[sort];

            const ordered = shown.toSorted(
              (a, b) =>
                yearDirection * (a.year - b.year) ||
                b.arrivalDateKnown - a.arrivalDateKnown ||
                direction * (a.availableDateTs - b.availableDateTs) ||
                a.vin.localeCompare(b.vin),
            );

            expect(page.nbHits).toBe(shown.length);
            expect(page.extraFullServiceCount).toBe(
              yardTypes === "self_service"
                ? matches.filter((row) => row.yardServiceType === "full_service").length
                : 0,
            );
            expect(page.hits.map((row) => row.vin)).toEqual(
              ordered.slice(0, 24).map((row) => row.vin),
            );
          }
        }
      }
    }),
  );
});

test("radius requires an origin and malformed coordinates or server-owned grants fail", async () => {
  const query = (raw: string) =>
    db.runPromise(searchGuest(new URLSearchParams(raw), checkedSecond * 1000, []));

  expect((await query("yardTypes=all&radius=25&lat=0&lng=0")).nbHits).toBe(0);
  const nearby = await query("yardTypes=all&radius=25&lat=41&lng=-93");
  expect(nearby.nbHits).toBe(records.length);
  expect(nearby.hits[0]?._rankingInfo).toEqual({ geoDistance: 0 });
  expect((await query("yardTypes=all&radius=25")).nbHits).toBe(records.length);

  for (const raw of [
    "lat=999&lng=1",
    "lat=&lng=",
    "tier=full",
    "hitsPerPage=1000",
    "hiddenSources[]=allied",
  ])
    await expect(query(raw)).rejects.toThrow();
});

test("guest text honors alternative tokens, exact phrases, exclusions and paid expression access", async () => {
  const query = (text: string, expression = false) => {
    const params = new URLSearchParams({ q: text, yardTypes: "all" });

    if (expression) params.set("syntax", "expression");

    return db.runPromise(searchGuest(params, checkedSecond * 1000, []));
  };

  for (const expression of [true, false]) {
    expect((await query("(Ford OR Toyota) AND !Camry", expression)).nbHits).toBe(
      records.filter((r) => r.make === "Ford").length,
    );
    expect((await query('"Audi SQ5"', expression)).hits.map((r) => r.vin)).toEqual([
      records[0]?.vin,
    ]);
  }

  await expect(query("make:Ford", true)).rejects.toThrow("advanced filters");
  await expect(query("Ford OR")).rejects.toThrow();
});

test("guest phrases match whole fields, folded aliases and VINs", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SAVEPOINT phrase_fixture`;
          const vin = "1TEST000000000001";
          yield* sql`UPDATE search.vehicle SET color='Blå-Grøn',
            make_aliases=ARRAY['legacy motors','atelier brun'],
            card=jsonb_set(card,'{sourceModel}','"F-150 XL"'::jsonb) WHERE vin=${vin}`;

          const query = (q: string) =>
            searchGuest(new URLSearchParams({ q, yardTypes: "all" }), checkedSecond * 1000, []);

          for (const phrase of [vin.toLowerCase(), "F-150 XL", "Blå-Grøn", "Atelier Brun"]) {
            const page = yield* query(JSON.stringify(phrase));
            expect(page.hits.map((card) => card.vin)).toEqual([vin]);
          }

          expect((yield* query('"Audi S5"')).nbHits).toBe(0);
          expect((yield* query('!"Atelier Brun"')).nbHits).toBe(records.length - 1);
          yield* sql`ROLLBACK TO SAVEPOINT phrase_fixture`;
        }),
      );
    }),
  );
});

test("self-service recovery counts only additional visible full-service vehicles", async () => {
  const [shown, all] = await Promise.all(
    ["self_service", "all"].map((type) =>
      db.runPromise(
        searchGuest(new URLSearchParams({ yardTypes: type }), checkedSecond * 1000, ["ipullupull"]),
      ),
    ),
  );

  const visible = records.filter((row) => row.source !== "ipullupull");
  expect(shown?.extraFullServiceCount).toBe(
    visible.filter((row) => row.yardServiceType === "full_service").length,
  );
  expect(shown?.extraFullServiceCount).toBeGreaterThan(0);
  expect(shown?.nbHits).toBe(
    visible.filter((row) => row.yardTypes.includes("self_service")).length,
  );
  expect(all?.extraFullServiceCount).toBe(0);
});

test("default guest counts match the exact vehicle scan with visible or hidden sources", async () => {
  for (const hidden of [[], ["allied"], ["ipullupull"], ["ipullupull", "allied"]] as const) {
    const exact = await db.runPromise(
      searchGuest(new URLSearchParams("sort=newest"), checkedSecond * 1000, hidden),
    );

    const indexed = await db.runPromise(
      searchGuest(new URLSearchParams(), checkedSecond * 1000, hidden),
    );

    expect(indexed).toEqual(exact);
  }
});

test("dashboard count receipts preserve source exclusions, yard scopes and the exact fallback", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const visible = records.filter((row) => row.source !== "allied");
      const selfService = visible.filter((row) => row.yardTypes.includes("self_service"));
      const fullService = visible.filter((row) => row.yardTypes.includes("full_service"));
      const bothServices = visible.filter((row) => row.yardTypes.length > 0);
      const extra = visible.filter((row) => row.yardServiceType === "full_service").length;

      const queries = [
        ["sort=oldest&page=1", selfService.length, extra],
        ["yardTypes=all&page=1", visible.length, 0],
        ["yardTypes=full_service&page=1", fullService.length, 0],
        ["yardTypes=self_service,full_service&page=1", bothServices.length, 0],
        ["yardTypes=all&sources[]=allied", 0, 0],
      ] as const;

      const read = (query: string) =>
        searchDashboard(new URLSearchParams(query), checkedSecond * 1000, {
          tier: "lite",
          hiddenSources: ["allied"],
        });

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SAVEPOINT stale_facets`;
          const verified = yield* Effect.forEach(queries, ([query]) => read(query));
          yield* sql`DELETE FROM search.facet_count WHERE source='ipullupull'`;
          yield* sql`UPDATE search.default_count_receipt SET valid=false,groups=NULL`;
          const exact = yield* Effect.forEach(queries, ([query]) => read(query));
          expect(exact).toEqual(verified);
          expect(
            exact.map(({ nbHits, extraFullServiceCount }) => [nbHits, extraFullServiceCount]),
          ).toEqual(queries.map(([, count, extraCount]) => [count, extraCount]));
          yield* sql`ROLLBACK TO SAVEPOINT stale_facets`;
        }),
      );
    }),
  );
});

test("oldest full-service dashboard pages keep VIN ties across both service and date groups", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SAVEPOINT oldest_ties`;
          yield* sql`UPDATE search.vehicle SET service=CASE WHEN make='Ford' THEN 'both' ELSE 'full_service' END,
            known=CASE WHEN year<2017 THEN 1 ELSE 0 END, arrival_ts=CASE WHEN year<2018 THEN 100 ELSE 200 END`;
          yield* sql`UPDATE search.default_count_receipt SET valid=false,groups=NULL`;

          const expected = yield* sql<{
            vin: string;
          }>`SELECT vin FROM search.vehicle WHERE source<>'allied'
            AND service IN ('full_service','both') ORDER BY known DESC,arrival_ts ASC,vin`;

          expect(expected.length).toBeGreaterThan(48);

          for (let page = 0; page <= Math.ceil(expected.length / 24); page++) {
            const params = new URLSearchParams({
              yardTypes: "full_service",
              sort: "oldest",
              page: String(page),
            });

            const result = yield* searchDashboard(params, checkedSecond * 1000, {
              tier: "lite",
              hiddenSources: ["allied"],
            });

            expect(result.nbHits).toBe(expected.length);
            expect(result.hits.map(({ vin }) => vin)).toEqual(
              expected.slice(page * 24, (page + 1) * 24).map(({ vin }) => vin),
            );
          }

          yield* sql`ROLLBACK TO SAVEPOINT oldest_ties`;
        }),
      );
    }),
  );
});

test("paid dashboard pages retain every visible VIN in order and honor the catalog facets", async () => {
  const shown = records
    .filter((r) => r.source !== "allied")
    .toSorted(
      (a, b) =>
        b.arrivalDateKnown - a.arrivalDateKnown ||
        b.availableDateTs - a.availableDateTs ||
        b.vin.localeCompare(a.vin),
    );

  const query = (raw: string, tier: "free" | "lite" | "full") =>
    db.runPromise(
      searchDashboard(new URLSearchParams(raw), checkedSecond * 1000, {
        tier,
        hiddenSources: ["allied"],
      }),
    );

  const distant = await query("yardTypes=all&q=ford&sort=year-desc&page=100000000", "lite");
  expect(distant.nbHits).toBeGreaterThan(0);
  expect(distant.hits).toEqual([]);

  for (const tier of ["lite", "full"] as const) {
    const vins = [];

    for (let i = 0; i <= Math.ceil(shown.length / 24); i++) {
      const page = await query("yardTypes=all&page=" + i, tier);
      expect(page.nbHits).toBe(shown.length);
      expect(page.hits.map((r) => r.vin)).toEqual(
        shown.slice(i * 24, (i + 1) * 24).map((r) => r.vin),
      );
      vins.push(...page.hits.map((r) => r.vin));
    }

    expect(vins).toEqual(shown.map((r) => r.vin));

    const scoped = await query(
      "yardTypes=all&makes[]=Ford&colors[]=Red&states[]=Iowa&yards[]=West+Yard&sources[]=pullnsave",
      tier,
    );

    expect(scoped.nbHits).toBe(
      shown.filter((r) => r.make === "Ford" && r.locationName === "West Yard").length,
    );
    expect(scoped.hits.every((r) => r.make === "Ford")).toBe(true);

    const expr = new URLSearchParams({
      yardTypes: "all",
      syntax: "expression",
      q: "(make:Ford OR make:Volvo) year:>=2017 !color:Black",
    });

    expect((await query(expr.toString(), tier)).nbHits).toBe(
      shown.filter((r) => ["Ford", "Volvo"].includes(r.make) && r.year >= 2017).length,
    );
    await expect(query("syntax=expression&q=make:Ford+OR+year:2017", tier)).rejects.toThrow(
      "Year conditions",
    );

    for (const bad of [
      "page=-1",
      "page=1.5",
      "page[]=1",
      "page=1&page=2",
      "hiddenSources[]=allied",
      "tier=full",
      "hitsPerPage=100",
    ])
      await expect(query(bad, tier)).rejects.toThrow();
  }

  expect(
    (await query("yardTypes=all&makes[]=Ford&colors[]=Blue", "free")).hits.map((r) => r.vin),
  ).toEqual(shown.slice(0, 24).map((r) => r.vin));
  await expect(query("page=1", "free")).rejects.toThrow();
});

test("hyphenated letter-digit model queries match Postgres signed-integer lexemes", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const extra = [
        fixture(901, { make: "Ford", model: "F-150", source_model: "F-150" }),
        fixture(902, { make: "Mazda", model: "CX-5", source_model: "CX-5" }),
        fixture(903, { make: "Dodge", model: "Ram 1500", source_model: "RAM 1500" }),
      ];

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SAVEPOINT hyphen_models`;
          yield* sql`INSERT INTO search.vehicle (
            vin, search_vin, source, make, color, year, service, known, arrival_ts,
            first_seen, alert_eligible, make_aliases, vin_tokens, search_tokens, words, card
          ) SELECT card->>'vin', upper(card->>'vin'), card->>'source', card->>'make',
              card->>'color', (card->>'year')::int, card->>'yardServiceType',
              (card->>'arrivalDateKnown')::int, (card->>'availableDateTs')::bigint,
              (card->>'firstSeenAt')::bigint, card->>'firstSighting' = 'arrival',
              ARRAY(SELECT lower(a) FROM jsonb_array_elements_text(card->'makeAliases') a),
              ARRAY(SELECT jsonb_array_elements_text(card->'vinPositionTokens')),
              ARRAY(SELECT jsonb_array_elements_text(card->'searchTokens')),
              to_tsvector('simple', concat_ws(' ',card->>'make',card->>'model',card->>'sourceModel',
                card->>'sourceMake',card->>'year',card->>'color')), card
            FROM jsonb_array_elements(${JSON.stringify(extra)}::jsonb) AS card`;

          for (const q of ["F-150", "Ford F-150", "F 150", "F-15"]) {
            const res = yield* searchGuest(new URLSearchParams({ q }), checkedSecond * 1000, []);

            expect(res.hits.map((h) => h.vin)).toEqual(["1TEST000000000901"]);
          }

          const cx5 = yield* searchGuest(
            new URLSearchParams({ q: "CX-5" }),
            checkedSecond * 1000,
            [],
          );

          expect(cx5.hits.map((h) => h.vin)).toEqual(["1TEST000000000902"]);

          yield* sql`ROLLBACK TO SAVEPOINT hyphen_models`;
        }),
      );
    }),
  );
});

test("dashboard radius search counts self-service and full-service hits in a single scan with geoDistance across sort modes", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      // Fixture rows sit at (41, -93) and (41.3, -93) with ipullupull/pullnsave (self-service) and allied (full-service).
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SAVEPOINT geo_point_index`;
          yield* sql`CREATE INDEX IF NOT EXISTS test_search_vehicle_geo_point ON search.vehicle USING gist (
            point(((card #>> '{_geoloc,lng}')::float8), ((card #>> '{_geoloc,lat}')::float8))
          ) WHERE (card #>> '{_geoloc,lat}') IS NOT NULL AND (card #>> '{_geoloc,lng}') IS NOT NULL`;

          const nearest = yield* searchGuest(
            new URLSearchParams({
              q: "Audi",
              lat: "41.3",
              lng: "-93",
              radius: "50",
              sort: "distance",
            }),
            checkedSecond * 1000,
            [],
          );

          expect(nearest.nbHits).toBe(7);
          expect(nearest.extraFullServiceCount).toBe(1);
          expect(nearest.hits[0]?.vin).toBe("1TEST000000000002");

          const RankedGeoHit = Schema.Struct({
            _rankingInfo: Schema.Struct({ geoDistance: Schema.Int }),
          });

          const readGeoDistance = Schema.decodeUnknownSync(RankedGeoHit);

          expect(readGeoDistance(nearest.hits[0])._rankingInfo.geoDistance).toBe(0);
          expect(readGeoDistance(nearest.hits[1])._rankingInfo.geoDistance).toBeGreaterThan(30_000);

          const withFullServiceExtra = yield* searchGuest(
            new URLSearchParams({
              q: "Toyota Camry",
              lat: "41",
              lng: "-93",
              radius: "25",
              sort: "newest",
            }),
            checkedSecond * 1000,
            [],
          );

          expect(withFullServiceExtra.nbHits).toBeGreaterThan(0);
          expect(withFullServiceExtra.extraFullServiceCount).toBeGreaterThan(0);
          expect(withFullServiceExtra.hits.length).toBeGreaterThan(0);
          expect(readGeoDistance(withFullServiceExtra.hits[0])._rankingInfo.geoDistance).toBe(0);

          const emptyRegion = yield* searchGuest(
            new URLSearchParams({
              q: "Toyota",
              lat: "25.76",
              lng: "-80.19",
              radius: "25",
            }),
            checkedSecond * 1000,
            [],
          );

          expect(emptyRegion.nbHits).toBe(0);
          expect(emptyRegion.extraFullServiceCount).toBe(0);
          expect(emptyRegion.hits).toEqual([]);
          expect(emptyRegion.filterRecovery).toEqual({ kind: "radius", count: 41 });

          const pastEnd = yield* searchDashboard(
            new URLSearchParams({
              q: "Audi",
              lat: "41.3",
              lng: "-93",
              radius: "50",
              page: "2",
            }),
            checkedSecond * 1000,
            { tier: "full", hiddenSources: [] },
          );

          expect(pastEnd.nbHits).toBe(7);
          expect(pastEnd.extraFullServiceCount).toBe(1);
          expect(pastEnd.hits).toEqual([]);

          const allServices = yield* searchDashboard(
            new URLSearchParams({
              q: "Audi",
              lat: "41.3",
              lng: "-93",
              radius: "50",
              yardTypes: "all",
            }),
            checkedSecond * 1000,
            { tier: "full", hiddenSources: [] },
          );

          expect(allServices.nbHits).toBe(8);
          expect(allServices.extraFullServiceCount).toBe(0);
          expect(allServices.hits).toHaveLength(8);

          yield* sql`ROLLBACK TO SAVEPOINT geo_point_index`;
        }),
      );
    }),
  );
});

test("drivetrain, transmission, engine, and trim filters work in dashboard search, expressions, and alerts", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const extra = [
        fixture(951, {
          make: "Subaru",
          model: "WRX",
          year: 2018,
          trim: "Limited",
          engine: "2.0L H4 Turbo",
          transmission: "6-Speed Manual",
          drive_type: "AWD",
        }),
        fixture(952, {
          make: "Ford",
          model: "F-250 Super Duty",
          year: 2019,
          trim: "King Ranch",
          engine: "6.7L V8 Turbo Diesel",
          transmission: "6-Speed Automatic",
          drive_type: "4WD",
        }),
        fixture(953, {
          make: "Honda",
          model: "Civic",
          year: 2017,
          trim: "EX",
          engine: "2.0L I4",
          transmission: "0-Speed CVT",
          drive_type: "FWD",
        }),
      ];

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SAVEPOINT spec_filters`;
          yield* sql`INSERT INTO search.vehicle (
            vin, search_vin, source, make, color, year, service, known, arrival_ts,
            first_seen, alert_eligible, make_aliases, vin_tokens, search_tokens, words, card,
            drivetrain, transmission_kind, engine_specs, trim_lower
          ) SELECT card->>'vin', upper(card->>'vin'), card->>'source', card->>'make',
              card->>'color', (card->>'year')::int, card->>'yardServiceType',
              (card->>'arrivalDateKnown')::int, (card->>'availableDateTs')::bigint,
              (card->>'firstSeenAt')::bigint, card->>'firstSighting' = 'arrival',
              ARRAY(SELECT lower(a) FROM jsonb_array_elements_text(card->'makeAliases') a),
              ARRAY(SELECT jsonb_array_elements_text(card->'vinPositionTokens')),
              ARRAY(SELECT jsonb_array_elements_text(card->'searchTokens')),
              to_tsvector('simple', concat_ws(' ',card->>'make',card->>'model',card->>'sourceModel',
                card->>'sourceMake',card->>'year',card->>'color')), card,
              card->>'drivetrain', card->>'transmissionKind',
              ARRAY(SELECT jsonb_array_elements_text(card->'engineSpecs')),
              card->>'trimLower'
            FROM jsonb_array_elements(${JSON.stringify(extra)}::jsonb) AS card`;

          const manualAwdTurbo = yield* searchDashboard(
            new URLSearchParams(
              "drivetrains[]=AWD&transmissions[]=Manual&engines[]=Turbo&trims[]=Limited",
            ),
            checkedSecond * 1000,
            { tier: "lite", hiddenSources: [] },
          );

          expect(manualAwdTurbo.nbHits).toBe(1);
          expect(manualAwdTurbo.hits.map((h) => h.vin)).toEqual(["1TEST000000000951"]);

          const dieselTruck = yield* searchDashboard(
            new URLSearchParams("drivetrains[]=4WD&engines[]=Diesel&engines[]=V8%2B"),
            checkedSecond * 1000,
            { tier: "full", hiddenSources: [] },
          );

          expect(dieselTruck.nbHits).toBe(1);
          expect(dieselTruck.hits.map((h) => h.vin)).toEqual(["1TEST000000000952"]);

          const expressionMatch = yield* searchDashboard(
            new URLSearchParams({
              syntax: "expression",
              q: 'drivetrain:4WD transmission:Automatic engine:Diesel trim:"King Ranch"',
            }),
            checkedSecond * 1000,
            { tier: "full", hiddenSources: [] },
          );

          expect(expressionMatch.nbHits).toBe(1);
          expect(expressionMatch.hits.map((h) => h.vin)).toEqual(["1TEST000000000952"]);

          const alertMatch = yield* matchAlertInSnapshot({
            query: "",
            filters: {
              drivetrains: ["AWD"],
              transmissions: ["Manual"],
              engines: ["Turbo"],
              trims: ["Limited"],
            },
            hiddenSources: [],
            lastCheckedAtMs: null,
            checkedThroughMs: checkedSecond * 1000,
          });

          expect(alertMatch.matchedCount).toBe(1);
          expect(alertMatch.vehicles.map((v) => v.vin)).toEqual(["1TEST000000000951"]);

          yield* sql`ROLLBACK TO SAVEPOINT spec_filters`;
        }),
      );
    }),
  );
});

test("an older link with a comma inside a yard name still finds that yard", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SAVEPOINT comma_yard`;
          yield* sql`UPDATE search.vehicle SET location_code='comma',
            card=jsonb_set(card,'{locationName}','"Ace, Boone"') WHERE right(vin,1)='4'`;
          yield* sql`INSERT INTO search.facet_count(source,location_code) SELECT DISTINCT source,location_code
            FROM search.vehicle WHERE location_code='comma'`;

          const count = (yards: string) =>
            Effect.map(
              searchDashboard(new URLSearchParams({ yards }), checkedSecond * 1000, {
                tier: "full",
                hiddenSources: [],
              }),
              (page) => page.nbHits,
            );

          const boone = yield* count("Ace, Boone");
          expect(boone).toBeGreaterThan(0);
          expect(yield* count("Unknown,Ace, Boone")).toBe(boone);
          expect(yield* count("Ace,Boone")).toBe(0);
          yield* sql`ROLLBACK TO SAVEPOINT comma_yard`;
        }),
      );
    }),
  );
});

test("broad searches count and page the same vehicles with and without the narrow copy after every kind of write", async () => {
  const queries = [
    "q=ford",
    "q=ford&sort=oldest&page=1",
    "q=ford&sort=year-desc",
    "q=ford&sort=relevance&yardTypes=all",
    "q=toyota&makes[]=Toyota&colors[]=Blue",
    "arrivalWindow=7d",
    "arrivalWindow=7d&sort=year-asc&yardTypes=full_service",
    "drivetrains[]=AWD&engines[]=V8&trims[]=xl&transmissions[]=Manual",
    "q=ford&lat=41.2&lng=-93&radius=250",
    "colors[]=Blue&lat=41.2&lng=-93&radius=500&sort=distance&yardTypes=all",
    "q=ford&states[]=Iowa&sort=oldest",
  ];

  // Multi-word and non-make queries read search.vehicle directly so trim words
  // match via search_tokens (not copied into search.vehicle_match).
  const trimAwareQueries = [
    "q=ford+focus",
    // Postgres splits this model code into words that must stay next to each other.
    "q=3e5ca",
  ];

  // Countable non-distance radius queries read totals from search.yard_point and
  // page hits from search.vehicle_match.
  const countedNearbyQueries = [
    "lat=41.2&lng=-93&radius=500&sort=newest",
    "lat=41.2&lng=-93&radius=500&sort=oldest",
    "lat=41.2&lng=-93&radius=500&sort=relevance",
    "lat=41.2&lng=-93&radius=500&sort=year-desc",
    "lat=41.2&lng=-93&radius=500&sort=year-asc&yardTypes=all",
    "lat=41.2&lng=-93&radius=500&sort=newest&yardTypes[]=self_service&yardTypes[]=full_service",
  ];

  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const read = (list: readonly string[]) =>
        Effect.forEach(list, (query) =>
          searchDashboard(new URLSearchParams(query), checkedSecond * 1000, {
            tier: "full",
            hiddenSources: ["allied"],
          }),
        );

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SAVEPOINT narrow_copy`;
          yield* sql`CREATE TEMP TABLE replaced ON COMMIT DROP AS
            SELECT * FROM search.vehicle WHERE right(vin,1) IN ('4','5')`;
          yield* sql`DELETE FROM search.vehicle WHERE right(vin,1) IN ('4','5','6')`;
          yield* sql`UPDATE replaced SET color='Blue', year=year-3, arrival_ts=arrival_ts-7200`;
          yield* sql`INSERT INTO search.vehicle SELECT * FROM replaced`;
          yield* sql`UPDATE search.vehicle SET service='full_service', drivetrain='AWD',
            engine_specs='{V8}', trim_lower='xl', transmission_kind='Manual'
            WHERE right(vin,1) IN ('4','8')`;
          yield* sql`UPDATE search.vehicle SET service='both' WHERE right(vin,1)='8'`;
          yield* sql`UPDATE search.vehicle SET words=to_tsvector('simple','toyota 3e5ca')
            WHERE right(vin,1)='7'`;

          const copied = yield* read(queries);
          const copiedTrimAware = yield* read(trimAwareQueries);
          const copiedNearby = yield* read(countedNearbyQueries);
          expect(copied.map((page) => page.nbHits > 0)).toEqual(queries.map(() => true));
          expect(copiedTrimAware.map((page) => page.nbHits > 0)).toEqual(
            trimAwareQueries.map(() => true),
          );
          expect(copiedNearby.map((page) => page.nbHits > 0 && page.hits.length > 0)).toEqual(
            countedNearbyQueries.map(() => true),
          );

          yield* sql`SAVEPOINT counted_from_copy`;
          yield* sql`DELETE FROM search.vehicle_match`;
          expect((yield* read(queries)).map((page) => page.nbHits)).toEqual(queries.map(() => 0));
          expect(yield* read(trimAwareQueries)).toEqual(copiedTrimAware);

          const emptiedNearby = yield* read(countedNearbyQueries);
          expect(emptiedNearby.map((page) => [page.nbHits, page.extraFullServiceCount])).toEqual(
            copiedNearby.map((page) => [page.nbHits, page.extraFullServiceCount]),
          );
          expect(emptiedNearby.map((page) => page.hits)).toEqual(
            countedNearbyQueries.map(() => []),
          );
          yield* sql`ROLLBACK TO SAVEPOINT counted_from_copy`;

          // A Worker can deploy before the migration has run.
          yield* sql`DROP TABLE search.vehicle_match`;
          expect(yield* read(queries)).toEqual(copied);
          expect(yield* read(countedNearbyQueries)).toEqual(copiedNearby);
          yield* sql`ROLLBACK TO SAVEPOINT narrow_copy`;
        }),
      );
    }),
  );
});

test("per-yard hiddenYards excludes only stale yards across search, counts, radius, and alerts while attaching yardConfirmedAt on >= 3d yards", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const nowMs = Date.UTC(2026, 11, 26, 20, 0, 0);
      const staleConfirmedAt = Date.UTC(2026, 11, 13, 12, 13, 0);
      const freshConfirmedAt = nowMs - 6 * 3_600_000;

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SAVEPOINT per_yard_visibility`;

          yield* sql`CREATE SCHEMA IF NOT EXISTS inventory`;
          yield* sql`CREATE TABLE IF NOT EXISTS inventory.yard (
            source text NOT NULL,
            code text NOT NULL,
            updated_at bigint NOT NULL,
            PRIMARY KEY (source, code)
          )`;

          // Split two urgiis yards: norbs (13d unconfirmed) and fresh (6h confirmed).
          const norbsCard = fixture(901, {
            source: "urgiis",
            location_code: "norbs",
            location_name: "Norbs Auto",
            make: "Honda",
            model: "Pilot",
            year: 2019,
            lat: 44.3,
            lng: -87.8,
            observed_arrival_at: checkedSecond * 1000,
          });

          const freshCard = fixture(902, {
            source: "urgiis",
            location_code: "fresh",
            location_name: "Fresh URG",
            make: "Honda",
            model: "Pilot",
            year: 2019,
            lat: 44.3,
            lng: -87.8,
            observed_arrival_at: (checkedSecond - 1) * 1000,
          });

          for (const card of [norbsCard, freshCard]) {
            yield* sql`INSERT INTO search.vehicle(
              vin, search_vin, source, location_code, make, color, year, service,
              known, arrival_ts, first_seen, alert_eligible, make_aliases,
              vin_tokens, search_tokens, words, card, drivetrain, transmission_kind,
              engine_specs, trim_lower
            ) VALUES (
              ${card.vin}, ${card.vin.toUpperCase()}, ${card.source}, ${card.locationCode},
              ${card.make}, ${card.color}, ${card.year}, ${card.yardServiceType},
              ${card.arrivalDateKnown}, ${card.availableDateTs}, ${card.firstSeenAt},
              ${card.firstSighting === "arrival"}, ${card.makeAliases}, ${card.vinPositionTokens},
              ${card.searchTokens}, to_tsvector('simple', 'honda pilot 2019'),
              ${JSON.stringify(card)}::jsonb, ${card.drivetrain}, ${card.transmissionKind},
              ${card.engineSpecs}, ${card.trimLower}
            )`;
          }

          yield* sql`INSERT INTO inventory.yard(source, code, updated_at) VALUES
            ('urgiis', 'norbs', ${staleConfirmedAt}),
            ('urgiis', 'fresh', ${freshConfirmedAt})
          ON CONFLICT (source, code) DO UPDATE SET updated_at = excluded.updated_at`;

          yield* sql`UPDATE search.default_count_receipt SET groups = (
            SELECT jsonb_agg(jsonb_build_object('source', source, 'service', service, 'vehicles', vehicles))
            FROM (SELECT source, service, sum(vehicles)::int AS vehicles FROM search.yard_point WHERE vehicles > 0 GROUP BY source, service) totals
          ) WHERE singleton`;

          // 1. Both visible: norbs gets yardConfirmedAt attached (>= 3d), fresh omits it.
          const visible = yield* searchDashboard(
            new URLSearchParams("q=pilot&yardTypes[]=all"),
            nowMs,
            { tier: "full", hiddenSources: [] },
          );

          expect(visible.nbHits).toBe(2);
          const norbsHit = visible.hits.find((hit) => hit["locationCode"] === "norbs");
          const freshHit = visible.hits.find((hit) => hit["locationCode"] === "fresh");
          expect(norbsHit?.["yardConfirmedAt"]).toBe(staleConfirmedAt);
          expect(freshHit?.["yardConfirmedAt"]).toBeUndefined();

          // 2. Hide only urgiis/norbs via hiddenYards: search, radius, default counts, and alerts exclude norbs but keep urgiis/fresh.
          const hiddenOnlyNorbs = [{ source: "urgiis" as const, code: "norbs" }];

          const filtered = yield* searchDashboard(
            new URLSearchParams("q=pilot&yardTypes[]=all"),
            nowMs,
            { tier: "full", hiddenSources: [], hiddenYards: hiddenOnlyNorbs },
          );

          expect(filtered.nbHits).toBe(1);
          expect(filtered.hits.map((hit) => hit["locationCode"])).toEqual(["fresh"]);

          const nearby = yield* searchDashboard(
            new URLSearchParams("lat=44.3&lng=-87.8&radius=25&yardTypes[]=all"),
            nowMs,
            { tier: "full", hiddenSources: [], hiddenYards: hiddenOnlyNorbs },
          );

          expect(nearby.nbHits).toBe(1);
          expect(nearby.hits.map((hit) => hit["locationCode"])).toEqual(["fresh"]);

          const unfilteredDefault = yield* searchGuest(
            new URLSearchParams("yardTypes[]=all"),
            nowMs,
            [],
          );

          const hiddenDefault = yield* searchGuest(
            new URLSearchParams("yardTypes[]=all"),
            nowMs,
            [],
            hiddenOnlyNorbs,
          );

          expect(hiddenDefault.nbHits).toBe(unfilteredDefault.nbHits - 1);

          const alertVisible = yield* matchAlertInSnapshot({
            ...all,
            query: "pilot",
            checkedThroughMs: nowMs,
            hiddenSources: [],
          });

          expect(alertVisible.matchedCount).toBe(2);
          expect(
            alertVisible.vehicles.find((v) => v.locationCode === "norbs")?.yardConfirmedAt,
          ).toBe(staleConfirmedAt);
          expect(
            alertVisible.vehicles.find((v) => v.locationCode === "fresh")?.yardConfirmedAt,
          ).toBeUndefined();

          const alertFiltered = yield* matchAlertInSnapshot({
            ...all,
            query: "pilot",
            checkedThroughMs: nowMs,
            hiddenSources: [],
            hiddenYards: hiddenOnlyNorbs,
          });

          expect(alertFiltered.matchedCount).toBe(1);
          expect(alertFiltered.vehicles.map((v) => v.locationCode)).toEqual(["fresh"]);

          // 3. Query plan check: filtering hiddenYards never joins inventory.yard inside search.vehicle queries.
          const planRows = yield* sql<{ "QUERY PLAN": string }>`EXPLAIN
            SELECT card FROM search.vehicle
            WHERE NOT (source = 'urgiis' AND location_code = 'norbs')
            ORDER BY known DESC, arrival_ts DESC, vin
            LIMIT 24`;

          const planText = planRows.map((row) => row["QUERY PLAN"]).join("\n");
          expect(planText).not.toContain("inventory.yard");
          expect(planText).toContain("Limit");

          yield* sql`ROLLBACK TO SAVEPOINT per_yard_visibility`;
        }),
      );
    }),
  );
});

test("kept vehicle in a fresh yard displays its own last_seen_at in search and alerts while fresh cars in the same yard omit it", async () => {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
      const freshYardAt = nowMs - 2 * 3_600_000;
      const keptCarAt = Date.UTC(2026, 11, 20, 10, 0, 0);

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SAVEPOINT kept_vehicle_freshness`;

          yield* sql`CREATE SCHEMA IF NOT EXISTS inventory`;
          yield* sql`CREATE TABLE IF NOT EXISTS inventory.yard (
            source text NOT NULL,
            code text NOT NULL,
            updated_at bigint NOT NULL,
            last_seen_at bigint,
            PRIMARY KEY (source, code)
          )`;
          yield* sql`CREATE TABLE IF NOT EXISTS inventory.vehicle (
            vin text PRIMARY KEY,
            source text NOT NULL,
            location_code text NOT NULL,
            last_seen_at bigint NOT NULL,
            missing_since_at bigint,
            kept_last_seen_at bigint
          )`;

          const keptCard = fixture(911, {
            source: "urgiis",
            location_code: "norbs",
            location_name: "Norbs Auto",
            make: "Chevrolet",
            model: "Equinox",
            year: 2019,
            lat: 44.3,
            lng: -87.8,
            observed_arrival_at: checkedSecond * 1000,
          });

          const freshCard = fixture(912, {
            source: "urgiis",
            location_code: "norbs",
            location_name: "Norbs Auto",
            make: "Chevrolet",
            model: "Equinox",
            year: 2020,
            lat: 44.3,
            lng: -87.8,
            observed_arrival_at: (checkedSecond - 1) * 1000,
          });

          const missingCard = fixture(913, {
            source: "urgiis",
            location_code: "norbs",
            location_name: "Norbs Auto",
            make: "Chevrolet",
            model: "Equinox",
            year: 2021,
            lat: 44.3,
            lng: -87.8,
            observed_arrival_at: (checkedSecond - 2) * 1000,
          });

          const nonCensusCard = fixture(914, {
            source: "alsauto",
            location_code: "main",
            location_name: "Als Auto",
            make: "Chevrolet",
            model: "Equinox",
            year: 2022,
            lat: 44.3,
            lng: -87.8,
            observed_arrival_at: (checkedSecond - 3) * 1000,
          });

          const returningCard = fixture(915, {
            source: "urgiis",
            location_code: "norbs",
            location_name: "Norbs Auto",
            make: "Chevrolet",
            model: "Equinox",
            year: 2023,
            lat: 44.3,
            lng: -87.8,
            observed_arrival_at: (checkedSecond - 4) * 1000,
          });

          const staleKeptNewerLastSeenCard = fixture(916, {
            source: "urgiis",
            location_code: "norbs",
            location_name: "Norbs Auto",
            make: "Chevrolet",
            model: "Equinox",
            year: 2024,
            lat: 44.3,
            lng: -87.8,
            observed_arrival_at: (checkedSecond - 5) * 1000,
          });

          for (const card of [
            keptCard,
            freshCard,
            missingCard,
            nonCensusCard,
            returningCard,
            staleKeptNewerLastSeenCard,
          ]) {
            yield* sql`INSERT INTO search.vehicle(
              vin, search_vin, source, location_code, make, color, year, service,
              known, arrival_ts, first_seen, alert_eligible, make_aliases,
              vin_tokens, search_tokens, words, card, drivetrain, transmission_kind,
              engine_specs, trim_lower
            ) VALUES (
              ${card.vin}, ${card.vin.toUpperCase()}, ${card.source}, ${card.locationCode},
              ${card.make}, ${card.color}, ${card.year}, ${card.yardServiceType},
              ${card.arrivalDateKnown}, ${card.availableDateTs}, ${card.firstSeenAt},
              ${card.firstSighting === "arrival"}, ${card.makeAliases}, ${card.vinPositionTokens},
              ${card.searchTokens}, to_tsvector('simple', 'chevrolet equinox'),
              ${JSON.stringify(card)}::jsonb, ${card.drivetrain}, ${card.transmissionKind},
              ${card.engineSpecs}, ${card.trimLower}
            )`;
          }

          const missingCarAt = Date.UTC(2026, 11, 21, 10, 0, 0);
          const nonCensusCarAt = Date.UTC(2026, 11, 19, 10, 0, 0);
          const staleOriginalAt = Date.UTC(2026, 11, 18, 10, 0, 0);

          yield* sql`INSERT INTO inventory.yard(source, code, updated_at, last_seen_at) VALUES
            ('urgiis', 'norbs', ${freshYardAt}, ${freshYardAt}),
            ('alsauto', 'main', ${freshYardAt}, NULL)
            ON CONFLICT (source, code) DO UPDATE
            SET updated_at = excluded.updated_at, last_seen_at = excluded.last_seen_at`;

          yield* sql`INSERT INTO inventory.vehicle(
            vin, source, location_code, last_seen_at, missing_since_at, kept_last_seen_at
          ) VALUES
            (${keptCard.vin}, 'urgiis', 'norbs', ${keptCarAt}, NULL, ${keptCarAt}),
            (${freshCard.vin}, 'urgiis', 'norbs', ${staleOriginalAt}, NULL, NULL),
            (${missingCard.vin}, 'urgiis', 'norbs', ${missingCarAt}, ${freshYardAt}, NULL),
            (${nonCensusCard.vin}, 'alsauto', 'main', ${nonCensusCarAt}, NULL, NULL),
            (${returningCard.vin}, 'urgiis', 'norbs', ${freshYardAt}, NULL, NULL),
            (${staleKeptNewerLastSeenCard.vin}, 'urgiis', 'norbs', ${freshYardAt}, NULL, ${keptCarAt})
          ON CONFLICT (vin) DO UPDATE SET
            source = excluded.source,
            location_code = excluded.location_code,
            last_seen_at = excluded.last_seen_at,
            missing_since_at = excluded.missing_since_at,
            kept_last_seen_at = excluded.kept_last_seen_at`;

          const page = yield* searchDashboard(
            new URLSearchParams("q=equinox&yardTypes[]=all"),
            nowMs,
            { tier: "full", hiddenSources: [] },
          );

          expect(page.nbHits).toBe(6);
          // Kept car preserves its frozen kept_last_seen_at.
          expect(page.hits.find((h) => h["vin"] === keptCard.vin)?.["yardConfirmedAt"]).toBe(
            keptCarAt,
          );
          // Fresh car with older v.last_seen_at inherits fresh y.last_seen_at (not stale).
          expect(
            page.hits.find((h) => h["vin"] === freshCard.vin)?.["yardConfirmedAt"],
          ).toBeUndefined();
          // Missing car preserves v.last_seen_at despite fresh y.last_seen_at.
          expect(page.hits.find((h) => h["vin"] === missingCard.vin)?.["yardConfirmedAt"]).toBe(
            missingCarAt,
          );
          // Non-census yard (y.last_seen_at IS NULL) falls back to v.last_seen_at.
          expect(page.hits.find((h) => h["vin"] === nonCensusCard.vin)?.["yardConfirmedAt"]).toBe(
            nonCensusCarAt,
          );
          // Returning car has cleared missing/kept fields and fresh last_seen_at.
          expect(
            page.hits.find((h) => h["vin"] === returningCard.vin)?.["yardConfirmedAt"],
          ).toBeUndefined();
          // Older Worker bumped v.last_seen_at without clearing stale kept_last_seen_at:
          // GREATEST(v.last_seen_at, v.kept_last_seen_at) resolves fresh (not stale).
          expect(
            page.hits.find((h) => h["vin"] === staleKeptNewerLastSeenCard.vin)?.["yardConfirmedAt"],
          ).toBeUndefined();

          const alert = yield* matchAlertInSnapshot({
            ...all,
            query: "equinox",
            checkedThroughMs: nowMs,
            hiddenSources: [],
          });

          expect(alert.vehicles.find((v) => v.vin === keptCard.vin)?.yardConfirmedAt).toBe(
            keptCarAt,
          );
          expect(
            alert.vehicles.find((v) => v.vin === freshCard.vin)?.yardConfirmedAt,
          ).toBeUndefined();
          expect(alert.vehicles.find((v) => v.vin === nonCensusCard.vin)?.yardConfirmedAt).toBe(
            nonCensusCarAt,
          );
          expect(
            alert.vehicles.find((v) => v.vin === returningCard.vin)?.yardConfirmedAt,
          ).toBeUndefined();
          expect(
            alert.vehicles.find((v) => v.vin === staleKeptNewerLastSeenCard.vin)?.yardConfirmedAt,
          ).toBeUndefined();

          yield* sql`ROLLBACK TO SAVEPOINT kept_vehicle_freshness`;
        }),
      );
    }),
  );
}, 20_000);
