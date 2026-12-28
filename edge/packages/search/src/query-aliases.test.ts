import { expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { checkedSecond, fixture } from "../test/search-inventory.ts";
import { AlertRequest, matchAlertInSnapshot } from "./alert-match.ts";
import { searchDashboard } from "./dashboard-search.ts";
import { addPackedSearchCards } from "./packed-card.ts";
import { indexGuestPhraseFields } from "./phrase-index.ts";
import {
  buildSearchTokenGroups,
  isSingleWordMakeTerm,
  splitAlphanumericCode,
  translateQueryAlias,
} from "./query-aliases.ts";
import { createVehicleMatch } from "./vehicle-match.ts";
import { createYardPoints } from "./yard-point.ts";

test("translateQueryAlias maps buyer make nicknames, misspellings, and hyphen-omitted model codes", () => {
  expect(translateQueryAlias("chevy")).toEqual({ tokens: ["chevrolet"], kind: "make" });
  expect(translateQueryAlias("chev")).toEqual({ tokens: ["chevrolet"], kind: "make" });
  expect(translateQueryAlias("cheverolet")).toEqual({ tokens: ["chevrolet"], kind: "make" });
  expect(translateQueryAlias("chevolet")).toEqual({ tokens: ["chevrolet"], kind: "make" });
  expect(translateQueryAlias("chevrolette")).toEqual({ tokens: ["chevrolet"], kind: "make" });
  expect(translateQueryAlias("vw")).toEqual({ tokens: ["volkswagen"], kind: "make" });
  expect(translateQueryAlias("volkswagon")).toEqual({ tokens: ["volkswagen"], kind: "make" });
  expect(translateQueryAlias("volswagon")).toEqual({ tokens: ["volkswagen"], kind: "make" });
  expect(translateQueryAlias("mb")).toEqual({ tokens: ["mercedes", "benz"], kind: "make" });
  expect(translateQueryAlias("mbenz")).toEqual({ tokens: ["mercedes", "benz"], kind: "make" });
  expect(translateQueryAlias("mercedes")).toEqual({ tokens: ["mercedes", "benz"], kind: "make" });
  expect(translateQueryAlias("infinity")).toEqual({ tokens: ["infiniti"], kind: "make" });
  expect(translateQueryAlias("landrover")).toEqual({ tokens: ["land", "rover"], kind: "make" });
  expect(translateQueryAlias("nissian")).toEqual({ tokens: ["nissan"], kind: "make" });
  expect(translateQueryAlias("mitsibishi")).toEqual({ tokens: ["mitsubishi"], kind: "make" });
  expect(translateQueryAlias("oldmobile")).toEqual({ tokens: ["oldsmobile"], kind: "make" });

  expect(translateQueryAlias("crv")).toEqual({ tokens: ["cr", "v"], kind: "model" });
  expect(translateQueryAlias("hrv")).toEqual({ tokens: ["hr", "v"], kind: "model" });
  expect(translateQueryAlias("rangerover")).toEqual({ tokens: ["range", "rover"], kind: "model" });
  expect(translateQueryAlias("minicooper")).toEqual({ tokens: ["mini", "cooper"], kind: "model" });

  // Canonical single-word makes and plain models do not self-alias.
  expect(translateQueryAlias("ford")).toBeNull();
  expect(translateQueryAlias("chevrolet")).toBeNull();
  expect(translateQueryAlias("malibu")).toBeNull();
});

test("splitAlphanumericCode splits glued model codes and keeps plain words untouched", () => {
  expect(splitAlphanumericCode("f150")).toEqual(["f", "150"]);
  expect(splitAlphanumericCode("f250")).toEqual(["f", "250"]);
  expect(splitAlphanumericCode("cx5")).toEqual(["cx", "5"]);
  expect(splitAlphanumericCode("es350")).toEqual(["es", "350"]);
  expect(splitAlphanumericCode("k1500")).toEqual(["k", "1500"]);
  expect(splitAlphanumericCode("c230")).toEqual(["c", "230"]);
  expect(splitAlphanumericCode("clk500")).toEqual(["clk", "500"]);
  expect(splitAlphanumericCode("malibu")).toBeNull();
  expect(splitAlphanumericCode("2015")).toBeNull();
  expect(splitAlphanumericCode("1g1yy26w")).toBeNull();
});

test("isSingleWordMakeTerm keeps broad single-word makes narrow and allows trim/model lookups", () => {
  for (const make of ["ford", "chevy", "chevrolet", "toyota", "honda", "bmw", "vw", "mb", "volvo"])
    expect(isSingleWordMakeTerm(make)).toBe(true);

  for (const other of ["civic", "lariat", "gxp", "denali", "c230", "f150", "mustang"])
    expect(isSingleWordMakeTerm(other)).toBe(false);
});

test("buildSearchTokenGroups expands aliases and split codes with a hard cap of 4 groups", () => {
  expect(buildSearchTokenGroups(["chevy", "malibu", "lt"])).toEqual([
    ["chevrolet", "malibu", "lt"],
  ]);
  expect(buildSearchTokenGroups(["ford", "f150", "xlt"])).toEqual([
    ["ford", "f150", "xlt"],
    ["ford", "f", "150", "xlt"],
  ]);
  expect(buildSearchTokenGroups(["honda", "crv", "ex"])).toEqual([
    ["honda", "cr", "v", "ex"],
    ["honda", "crv", "ex"],
  ]);
  expect(buildSearchTokenGroups(["f150", "k1500", "cx5", "es350"]).length).toBeLessThanOrEqual(4);
});

const catalogRecords = [
  fixture(1, { make: "Chevrolet", model: "Malibu", year: 2016, trim: "LT", color: "Silver" }),
  fixture(2, { make: "Chevrolet", model: "Malibu", year: 2015, trim: "LS", color: "Blue" }),
  fixture(3, { make: "Chevrolet", model: "C/K 1500", year: 1995, trim: "WT", color: "White" }),
  fixture(4, {
    make: "Chevrolet",
    model: "Silverado 1500",
    year: 2006,
    trim: "LT",
    color: "Black",
  }),
  fixture(5, { make: "Chevrolet", model: "Silverado 2500", year: 2006, trim: "LT", color: "Red" }),
  fixture(6, { make: "Chevrolet", model: "Tahoe", year: 2002, trim: "Z71", color: "Green" }),
  fixture(7, { make: "Toyota", model: "Camry", year: 2014, trim: "LE", color: "White" }),
  fixture(8, { make: "Toyota", model: "Camry", year: 2014, trim: "SE", color: "Gray" }),
  fixture(9, { make: "Hyundai", model: "Elantra", year: 2017, trim: "SE", color: "Blue" }),
  fixture(10, { make: "Hyundai", model: "Elantra", year: 2017, trim: "Limited", color: "Black" }),
  fixture(11, { make: "Ford", model: "F-150", year: 2015, trim: "XLT", color: "Red" }),
  fixture(12, { make: "Ford", model: "F-150", year: 2016, trim: "Lariat", color: "White" }),
  fixture(13, { make: "Ford", model: "F-250", year: 2012, trim: "XL", color: "Silver" }),
  fixture(14, { make: "Honda", model: "Accord", year: 2015, trim: "EX", color: "Silver" }),
  fixture(15, { make: "Honda", model: "Civic", year: 2014, trim: "LX", color: "Gray" }),
  fixture(16, { make: "Honda", model: "CR-V", year: 2013, trim: "EX-L", color: "Blue" }),
  // Mustang ranking fixtures: exact model (17) > exact trim (18) > prefix (19) > typo (20)
  fixture(17, {
    make: "Ford",
    model: "Mustang GT",
    year: 2004,
    trim: "Base",
    observed_arrival_at: (checkedSecond - 400) * 1000,
  }),
  fixture(18, {
    make: "Ford",
    model: "Mustang",
    year: 2006,
    trim: "GT",
    observed_arrival_at: (checkedSecond - 300) * 1000,
  }),
  fixture(19, {
    make: "Ford",
    model: "Mustang",
    source_model: "Shelby GT500",
    year: 2008,
    trim: "Base",
    observed_arrival_at: (checkedSecond - 200) * 1000,
  }),
  fixture(20, {
    make: "Ford",
    model: "Mustang",
    source_model: "Mustang G",
    year: 2009,
    trim: "V6",
    observed_arrival_at: (checkedSecond - 100) * 1000,
  }),
  fixture(21, { make: "Pontiac", model: "G6", year: 2008, trim: "GXP", color: "Red" }),
  fixture(22, { make: "Pontiac", model: "G6", year: 2008, trim: "Base", color: "White" }),
  fixture(23, {
    make: "Mercedes-Benz",
    model: "C-Class",
    year: 2007,
    trim: "C230",
    color: "Silver",
  }),
  fixture(24, {
    make: "Mercedes-Benz",
    model: "C-Class",
    year: 2007,
    trim: "C300",
    color: "Black",
  }),
  fixture(25, { make: "Volkswagen", model: "Passat", year: 2002, trim: "GLS", color: "Silver" }),
  fixture(26, { make: "Volkswagen", model: "Jetta", year: 2003, trim: "GL", color: "Blue" }),
  fixture(27, { make: "Mazda", model: "CX-5", year: 2016, trim: "Touring", color: "Red" }),
  fixture(28, { make: "Lexus", model: "ES 350", year: 2014, trim: "Base", color: "Pearl" }),
  fixture(29, { make: "Infiniti", model: "QX80", year: 2019, trim: "Luxe", color: "Black" }),
  fixture(30, { make: "Land Rover", model: "Range Rover", year: 2015, trim: "Supercharged" }),
  fixture(31, { make: "Acura", model: "RSX", year: 2006, trim: "Type-S", color: "Silver" }),
  fixture(32, { make: "GMC", model: "Yukon", year: 2018, trim: "Denali", color: "White" }),
  fixture(33, { make: "Dodge", model: "Dakota", year: 2002, trim: "R/T", color: "Red" }),
  fixture(34, { make: "Toyota", model: "Tacoma", year: 2024, trim: "TRD Off-Road", color: "Gray" }),
  fixture(35, { make: "BMW", model: "325Ci", year: 2003, trim: "Base", color: "Silver" }),
  fixture(36, { make: "Volvo", model: "740", year: 1990, trim: "GLE", color: "Blue" }),
  fixture(37, { make: "Audi", model: "Q5", year: 2015, trim: "Premium Plus", color: "White" }),
  fixture(38, {
    make: "Subaru",
    model: "Forester",
    year: 2016,
    trim: "2.5i Limited",
    color: "Green",
  }),
  fixture(39, { make: "Nissan", model: "Altima", year: 2015, trim: "2.5 SL", color: "Gray" }),
  fixture(40, { make: "Mitsubishi", model: "Lancer", year: 2011, trim: "GTS", color: "Red" }),
  fixture(41, { make: "Oldsmobile", model: "Alero", year: 2003, trim: "GLS", color: "Tan" }),
  fixture(42, { make: "Mini", model: "Cooper", year: 2012, trim: "S", color: "Red" }),
  fixture(43, { make: "Jeep", model: "Wrangler", year: 2014, trim: "Sahara", color: "Black" }),
  fixture(44, {
    make: "Mercedes-Benz",
    model: "CLK-Class",
    year: 2005,
    trim: "CLK500",
    color: "Silver",
  }),
  fixture(45, { make: "Lexus", model: "SC 400", year: 1997, trim: "Base", color: "Green" }),
  fixture(46, { make: "Hyundai", model: "Veloster", year: 2016, trim: "Turbo", color: "Orange" }),
];

const vin = (number: number) => "1TEST0000" + String(number).padStart(8, "0");

const seedCatalog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SCHEMA search`;
  yield* sql`CREATE TABLE search.vehicle AS
    SELECT card->>'vin' COLLATE "C" AS vin, upper(card->>'vin') COLLATE "C" AS search_vin,
      card->>'source' AS source, card->>'locationCode' AS location_code, card->>'make' AS make, card->>'color' AS color,
      (card->>'year')::int AS year, card->>'yardServiceType' AS service,
      (card->>'arrivalDateKnown')::int AS known, (card->>'availableDateTs')::bigint AS arrival_ts,
      (card->>'firstSeenAt')::bigint AS first_seen, card->>'firstSighting' = 'arrival' AS alert_eligible,
      ARRAY(SELECT lower(a) FROM jsonb_array_elements_text(card->'makeAliases') a) AS make_aliases,
      ARRAY(SELECT jsonb_array_elements_text(card->'vinPositionTokens')) AS vin_tokens,
      ARRAY(SELECT jsonb_array_elements_text(card->'searchTokens')) AS search_tokens,
      to_tsvector('simple', concat_ws(' ',card->>'make',card->>'model',card->>'sourceModel',
        card->>'sourceMake',card->>'year',card->>'color')) AS words, card,
      card->>'drivetrain' AS drivetrain,
      card->>'transmissionKind' AS transmission_kind,
      ARRAY(SELECT jsonb_array_elements_text(card->'engineSpecs')) AS engine_specs,
      card->>'trimLower' AS trim_lower
    FROM jsonb_array_elements(${JSON.stringify(catalogRecords)}::jsonb) AS card`;
  yield* sql`ALTER TABLE search.vehicle ALTER COLUMN engine_specs SET DEFAULT '{}'`;
  yield* sql`ALTER TABLE search.vehicle ALTER COLUMN location_code SET DEFAULT 'example'`;
  yield* addPackedSearchCards;
  yield* indexGuestPhraseFields;
  yield* createYardPoints;
  yield* createVehicleMatch;
  yield* sql`CREATE TABLE search.facet_count AS SELECT source,location_code,service,make,count(*)::int AS vehicles FROM search.vehicle GROUP BY source,location_code,service,make`;
  yield* sql`CREATE TABLE search.default_count_receipt (singleton boolean PRIMARY KEY, valid boolean NOT NULL, groups jsonb)`;
  yield* sql`INSERT INTO search.default_count_receipt
    SELECT true,true,jsonb_agg(to_jsonb(f)) FROM (
      SELECT source,service,sum(vehicles) AS vehicles FROM search.facet_count GROUP BY source,service
    ) f`;
});

test("nicknames, trims, split codes, typos, and 50-query regression list match accurately and rank exact make/model first", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* seedCatalog;

      const run = (q: string, sort: string = "relevance") =>
        searchDashboard(new URLSearchParams({ q, sort }), checkedSecond * 1000, {
          tier: "full",
          hiddenSources: [],
        });

      // Exact make/model > exact trim > prefix > typo ranking check on "mustang gt"
      const mustang = yield* run("mustang gt", "relevance");
      expect(mustang.hits.map((h) => String(h.vin))).toEqual([vin(17), vin(18), vin(19)]);

      // All sort modes work with trim + nickname queries (including year-desc/year-asc/distance)
      for (const sort of ["newest", "oldest", "relevance", "year-desc", "year-asc", "distance"]) {
        const params = new URLSearchParams({ q: "chevy malibu lt", sort });

        if (sort === "distance") {
          params.set("lat", "41");
          params.set("lng", "-93");
          params.set("radius", "50");
        }

        const page = yield* searchDashboard(params, checkedSecond * 1000, {
          tier: "full",
          hiddenSources: [],
        });

        expect(page.nbHits).toBe(1);
        expect(page.hits[0]?.vin).toBe(vin(1));
      }

      // Saved search alerts share vehicleSelection and pick up trims + nicknames
      for (const [query, expected] of [
        ["Pontiac G6 GXP", [vin(21)]],
        ["chevy malibu lt", [vin(1)]],
        ["ford f150 xlt", [vin(11)]],
        ["2007 mercedes c230", [vin(23)]],
      ] as const) {
        const req = yield* Schema.decodeUnknownEffect(AlertRequest)(
          {
            query,
            filters: {},
            hiddenSources: [],
            lastCheckedAtMs: null,
            checkedThroughMs: checkedSecond * 1000 + 999,
          },
          { onExcessProperty: "error" },
        );

        const alert = yield* matchAlertInSnapshot(req);
        expect(alert.vehicles.map((v) => v.vin)).toEqual([...expected]);
      }

      // 50-query buyer regression suite: common makes, nicknames, trims, split codes, typos
      const regressionCases: ReadonlyArray<readonly [string, readonly number[]]> = [
        // Common makes (single-word narrow path)
        ["ford", [11, 12, 13, 17, 18, 19, 20]],
        ["chevrolet", [1, 2, 3, 4, 5, 6]],
        ["toyota", [7, 8, 34]],
        ["honda", [14, 15, 16]],
        ["bmw", [35]],
        ["volvo", [36]],
        ["subaru", [38]],
        ["nissan", [39]],
        ["jeep", [43]],
        ["audi", [37]],
        // Make nicknames & misspellings
        ["chevy", [1, 2, 3, 4, 5, 6]],
        ["chev malibu", [1, 2]],
        ["chevy malibu", [1, 2]],
        ["chevy k1500", [3]],
        ["chevy silverado 1500", [4]],
        ["2006 chevy silverado 2500", [5]],
        ["2002 chevy tahoe", [6]],
        ["vw jetta", [26]],
        ["volkswagon passat", [25]],
        ["volswagon passat", [25]],
        ["mb c230", [23]],
        ["mercedes c230", [23]],
        ["2007 mercedes c230", [23]],
        ["infinity qx80", [29]],
        ["landrover rangerover", [30]],
        ["nissian altima", [39]],
        ["mitsibishi lancer", [40]],
        ["oldmobile alero", [41]],
        ["minicooper s", [42]],
        // Trims
        ["camry le", [7]],
        ["camry se", [8]],
        ["elantra se", [9]],
        ["elantra limited", [10]],
        ["malibu lt", [1]],
        ["chevy malibu lt", [1]],
        ["honda accord ex", [14]],
        ["honda civic lx", [15]],
        ["pontiac g6 gxp", [21]],
        ["2006 acura rsx type s", [31]],
        ["2018 gmc denali", [32]],
        ["2024 toyota tacoma trd off road", [34]],
        ["2016 hyundai veloster turbo orange", [46]],
        ["clk500", [44]],
        // Split codes (glued, hyphenated, spaced)
        ["ford f150", [11, 12]],
        ["ford f-150", [11, 12]],
        ["ford f 150", [11, 12]],
        ["ford f150 xlt", [11]],
        ["f-150 lariat", [12]],
        ["f 150 lariat", [12]],
        ["ford f250", [13]],
        ["mazda cx5", [27]],
        ["honda crv", [16]],
        ["lexus es350", [28]],
        ["sc400", [45]],
        // Typos (single-character extra letter deletion in wordQuery)
        ["honda ciivic", [15]],
        ["toyoata camry", [7, 8]],
        ["subaruu forester", [38]],
      ];

      for (const [query, expectedIds] of regressionCases) {
        const page = yield* run(query, "relevance");

        const topIds = page.hits
          .slice(0, expectedIds.length)
          .map((h) => String(h.vin))
          .sort();

        expect([query, topIds]).toEqual([query, expectedIds.map(vin).sort()]);
      }

      // Negative false-positive check: "mercedes c230" must not match C300
      const c230 = yield* run("mercedes c230", "relevance");
      expect(c230.hits.map((h) => String(h.vin))).toEqual([vin(23)]);

      // Typo exclusion under default newest sort: "chevy k1500" must NOT include Silverado 1500 in hits or nbHits
      const k1500Newest = yield* run("chevy k1500", "newest");
      expect(k1500Newest.nbHits).toBe(1);
      expect(k1500Newest.hits.map((h) => String(h.vin))).toEqual([vin(3)]);

      // Exact query blocked by year filter must NOT fall back to Silverado 1500 typos; it recovers via year filter
      const k1500WrongYear = yield* run("2006 chevy k1500", "newest");
      expect(k1500WrongYear.nbHits).toBe(0);
      expect(k1500WrongYear.filterRecovery).toEqual({
        kind: "year",
        count: 1,
        clearedQuery: "chevy k1500",
      });

      // Exact query blocked by radius filter must NOT fall back to Silverado 1500 typos; it recovers nationwide
      const k1500WrongRadius = yield* searchDashboard(
        new URLSearchParams({ q: "chevy k1500", lat: "25.76", lng: "-80.19", radius: "25" }),
        checkedSecond * 1000,
        { tier: "full", hiddenSources: [] },
      );

      expect(k1500WrongRadius.nbHits).toBe(0);
      expect(k1500WrongRadius.filterRecovery).toEqual({ kind: "radius", count: 1 });

      // Real typo WITH a matching radius still falls back to typo matches inside the radius
      const typoInRadius = yield* searchDashboard(
        new URLSearchParams({ q: "honda ciivic", lat: "41", lng: "-93", radius: "50" }),
        checkedSecond * 1000,
        { tier: "full", hiddenSources: [] },
      );

      expect(typoInRadius.nbHits).toBe(1);
      expect(typoInRadius.hits.map((h) => String(h.vin))).toEqual([vin(15)]);

      // Real typo blocked by radius falls back to typo filter recovery
      const typoOutsideRadius = yield* searchDashboard(
        new URLSearchParams({ q: "honda ciivic", lat: "25.76", lng: "-80.19", radius: "25" }),
        checkedSecond * 1000,
        { tier: "full", hiddenSources: [] },
      );

      expect(typoOutsideRadius.nbHits).toBe(0);
      expect(typoOutsideRadius.filterRecovery).toEqual({ kind: "radius", count: 1 });

      // URL year filter recovery omits clearedQuery
      const urlYearRecovery = yield* searchDashboard(
        new URLSearchParams({ q: "camry le", minYear: "2020", maxYear: "2024" }),
        checkedSecond * 1000,
        { tier: "full", hiddenSources: [] },
      );

      expect(urlYearRecovery.nbHits).toBe(0);
      expect(urlYearRecovery.filterRecovery).toEqual({ kind: "year", count: 1 });

      // Multi-filter recovery prefers removing a single filter when possible, otherwise falls back to "all"
      const multiFilterAll = yield* searchDashboard(
        new URLSearchParams({
          q: "camry le",
          minYear: "2020",
          "colors[]": "Black",
        }),
        checkedSecond * 1000,
        { tier: "full", hiddenSources: [] },
      );

      expect(multiFilterAll.nbHits).toBe(0);
      expect(multiFilterAll.filterRecovery).toEqual({ kind: "all", count: 1 });

      // Truly nonexistent vehicle gets no filterRecovery
      const nonexistent = yield* searchDashboard(
        new URLSearchParams({ q: "mclaren f1", minYear: "2020" }),
        checkedSecond * 1000,
        { tier: "full", hiddenSources: [] },
      );

      expect(nonexistent.nbHits).toBe(0);
      expect(nonexistent.filterRecovery).toBeUndefined();

      // Free tier with arrivalWindow + scoped state + radius: "all" (Clear filters) drops
      // arrivalWindow along with facets so the promised count matches `?q=camry` exactly.
      const freeAllCamry = yield* searchDashboard(
        new URLSearchParams({ q: "camry" }),
        (checkedSecond + 30 * 86400) * 1000,
        { tier: "free", hiddenSources: [] },
      );

      const freeFilteredCamry = yield* searchDashboard(
        new URLSearchParams({
          q: "camry",
          arrivalWindow: "7d",
          "states[]": "Alaska",
          lat: "25.76",
          lng: "-80.19",
          radius: "25",
        }),
        (checkedSecond + 30 * 86400) * 1000,
        { tier: "free", hiddenSources: [] },
      );

      expect(freeFilteredCamry.nbHits).toBe(0);
      expect(freeFilteredCamry.filterRecovery).toEqual({
        kind: "all",
        count: freeAllCamry.nbHits,
      });

      // Browse-mode multi-filter empty search falls back to "all" via default count receipt.
      const browseTotal = yield* searchDashboard(new URLSearchParams(), checkedSecond * 1000, {
        tier: "free",
        hiddenSources: [],
      });

      const browseMultiEmpty = yield* searchDashboard(
        new URLSearchParams({
          minYear: "2027",
          lat: "25.76",
          lng: "-80.19",
          radius: "25",
        }),
        checkedSecond * 1000,
        { tier: "free", hiddenSources: [] },
      );

      expect(browseMultiEmpty.nbHits).toBe(0);
      expect(browseMultiEmpty.filterRecovery).toEqual({
        kind: "all",
        count: browseTotal.nbHits,
      });

      // Opting out of filterRecovery (e.g. MCP callers) skips recovery while preserving typo rules.
      const optedOutExact = yield* searchDashboard(
        new URLSearchParams({ q: "2006 chevy k1500" }),
        checkedSecond * 1000,
        { tier: "full", hiddenSources: [] },
        undefined,
        { includeFilterRecovery: false },
      );

      expect(optedOutExact.nbHits).toBe(0);
      expect(optedOutExact.filterRecovery).toBeUndefined();

      const optedOutTypo = yield* searchDashboard(
        new URLSearchParams({ q: "honda ciivic" }),
        checkedSecond * 1000,
        { tier: "full", hiddenSources: [] },
        undefined,
        { includeFilterRecovery: false },
      );

      expect(optedOutTypo.nbHits).toBe(1);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);
