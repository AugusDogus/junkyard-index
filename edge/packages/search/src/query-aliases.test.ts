import { expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { checkedSecond, fixture } from "../test/search-inventory.ts";
import { AlertRequest, matchAlert, matchAlertInSnapshot } from "./alert-match.ts";
import { searchDashboard } from "./dashboard-search.ts";
import { guestText } from "./guest-text.ts";
import { addPackedSearchCards } from "./packed-card.ts";
import { indexGuestPhraseFields } from "./phrase-index.ts";
import {
  buildSearchTokenGroups,
  compileQueryWords,
  isSingleWordMakeTerm,
  splitAlphanumericCode,
  translateQueryAlias,
} from "./query-aliases.ts";
import { createVehicleMatch } from "./vehicle-match.ts";
import { createYardPoints } from "./yard-point.ts";
import { vehicleSelection } from "./search.ts";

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

test("splitAlphanumericCode splits glued model codes and keeps plain words and years untouched", () => {
  expect(splitAlphanumericCode("f150")).toEqual(["f", "150"]);
  expect(splitAlphanumericCode("f250")).toEqual(["f", "250"]);
  expect(splitAlphanumericCode("cx5")).toEqual(["cx", "5"]);
  expect(splitAlphanumericCode("es350")).toEqual(["es", "350"]);
  expect(splitAlphanumericCode("k1500")).toEqual(["k", "1500"]);
  expect(splitAlphanumericCode("c230")).toEqual(["c", "230"]);
  expect(splitAlphanumericCode("clk500")).toEqual(["clk", "500"]);
  expect(splitAlphanumericCode("328i")).toEqual(["328", "i"]);
  expect(splitAlphanumericCode("328xi")).toEqual(["328", "xi"]);
  expect(splitAlphanumericCode("350z")).toEqual(["350", "z"]);
  expect(splitAlphanumericCode("240sx")).toEqual(["240", "sx"]);
  expect(splitAlphanumericCode("2500hd")).toEqual(["2500", "hd"]);
  expect(splitAlphanumericCode("3000gt")).toEqual(["3000", "gt"]);
  expect(splitAlphanumericCode("malibu")).toBeNull();
  expect(splitAlphanumericCode("2015")).toBeNull();
  expect(splitAlphanumericCode("2005s")).toBeNull();
  expect(splitAlphanumericCode("1998i")).toBeNull();
  expect(splitAlphanumericCode("1g1yy26w")).toBeNull();
});

test("compileQueryWords and buildSearchTokenGroups compile joined and spaced codes symmetrically with strict guards", () => {
  // All joined and spaced model-code pairs compile identically across exactWords, strictWords,
  // phraseWords, tokenGroups, and guardedTokenGroups (separate-word prefix fallbacks live in `words` only).
  const exactSymmetricPairs: ReadonlyArray<readonly [readonly string[], readonly string[]]> = [
    [["is300"], ["is", "300"]],
    [["rx350"], ["rx", "350"]],
    [
      ["mercedes", "c300"],
      ["mercedes", "c", "300"],
    ],
    [
      ["lexus", "es300"],
      ["lexus", "es", "300"],
    ],
    [["g35"], ["g", "35"]],
    [["f150"], ["f", "150"]],
    [["c1500"], ["c", "1500"]],
    [["m3"], ["m", "3"]],
    [["s10"], ["s", "10"]],
    [["e350"], ["e", "350"]],
    [["es350"], ["es", "350"]],
    [["b2200"], ["b", "2200"]],
    [["es300h"], ["es", "300h"]],
    [
      ["ford", "f150", "xl"],
      ["ford", "f", "150", "xl"],
    ],
    [
      ["ford", "f150", "xlt"],
      ["ford", "f", "150", "xlt"],
    ],
    [
      ["lexus", "is300", "f", "sport"],
      ["lexus", "is", "300", "f", "sport"],
    ],
    [
      ["bmw", "328i"],
      ["bmw", "328", "i"],
    ],
    [
      ["bmw", "328xi"],
      ["bmw", "328", "xi"],
    ],
    [["350z"], ["350", "z"]],
    [["240sx"], ["240", "sx"]],
    [
      ["chrysler", "300c"],
      ["chrysler", "300", "c"],
    ],
    [["crv"], ["cr", "v"]],
    [["hrv"], ["hr", "v"]],
    [["es300h"], ["es", "300", "h"]],
    [["es300h"], ["es300", "h"]],
    [["rx350h"], ["rx", "350", "h"]],
    [["g35x"], ["g", "35", "x"]],
  ];

  for (const [joined, spaced] of exactSymmetricPairs) {
    const cJoined = compileQueryWords(joined);
    const cSpaced = compileQueryWords(spaced);
    expect(cSpaced.exactWords).toEqual(cJoined.exactWords);
    expect(cSpaced.strictWords).toEqual(cJoined.strictWords);
    expect(cSpaced.phraseWords).toEqual(cJoined.phraseWords);
    expect(cSpaced.tokenGroups).toEqual(cJoined.tokenGroups);
    expect(cSpaced.guardedTokenGroups).toEqual(cJoined.guardedTokenGroups);
    expect(buildSearchTokenGroups(spaced)).toEqual(buildSearchTokenGroups(joined));
  }

  // Split exact clauses never carry a trailing prefix wildcard (no c:*, m:*, l:*, 35:*).
  // For dl codes when adjacentSplits=true (default), exactWords keeps only the joined lexeme
  // (`300c:*`) while split matching runs per-field via guardedTokenGroups / dlUnits so
  // concatenated `words` (`C 300 | C 300` -> `c 300 c 300`) cannot trigger cross-field matches.
  expect(compileQueryWords(["300c"]).exactWords).toEqual(["300c:*"]);
  expect(compileQueryWords(["300", "c"]).exactWords).toEqual(["300c:*"]);
  expect(compileQueryWords(["300m"]).exactWords).toEqual(["300m:*"]);
  expect(compileQueryWords(["500l"]).exactWords).toEqual(["500l:*"]);
  expect(compileQueryWords(["g35"]).exactWords).toEqual(["(g35:* | (g <-> (35 | -35)))"]);
  expect(compileQueryWords(["g", "35"]).exactWords).toEqual(["(g35:* | (g <-> (35 | -35)))"]);

  // partialWords omits all single-character typo deletions while preserving non-typo
  // partial/prefix branches and 1-digit completions for 2-digit codes only.
  expect(compileQueryWords(["ranger"]).partialWords).toEqual(["ranger:*"]);
  expect(compileQueryWords(["aveo"]).partialWords).toEqual(["aveo:*"]);
  expect(compileQueryWords(["soul"]).partialWords).toEqual(["soul:*"]);
  expect(compileQueryWords(["es350"]).partialWords).toEqual(["(es350:* | (es <-> (350 | -350)))"]);
  expect(compileQueryWords(["300c"]).partialWords).toEqual(["300c:*"]);
  expect(compileQueryWords(["chrysler", "300", "t"]).partialWords).toEqual([
    "chrysler",
    "(300t:* | ((300 | -300) & t:*))",
  ]);
  expect(compileQueryWords(["chrysler", "300", "to"]).partialWords).toEqual([
    "chrysler",
    "(300to:* | ((300 | -300) & to:*))",
  ]);
  expect(compileQueryWords(["chrysler", "200", "t"]).partialWords).toEqual([
    "chrysler",
    "(200t:* | ((200 | -200) & t:*))",
  ]);
  expect(compileQueryWords(["328", "ba"]).partialWords).toEqual([
    "(328ba:* | ((328 | -328) & ba:*))",
  ]);
  expect(compileQueryWords(["mustang", "gt", "20"]).partialWords).toEqual([
    "mustang",
    "(gt20:* | (gt <-> (20 | -20)) | (gt & 20:*))",
  ]);
  expect(compileQueryWords(["f", "1"]).partialWords).toEqual([
    "(f1:* | (f <-> (1 | -1)) | (f & 1:*) | (f <-> (1:* | -1:*)))",
  ]);
  expect(compileQueryWords(["f", "15"]).partialWords[0]).toContain("150 | -150");
  expect(compileQueryWords(["g", "35"]).partialWords[0]).toContain("350 | -350");
  expect(compileQueryWords(["g", "35"]).partialWords[0]).not.toContain("3500");
  expect(compileQueryWords(["g", "350"]).partialWords).toEqual(
    compileQueryWords(["g350"]).partialWords,
  );
  expect(compileQueryWords(["c", "350"]).partialWords).toEqual(
    compileQueryWords(["c350"]).partialWords,
  );
  expect(compileQueryWords(["c", "250"]).partialWords).toEqual(
    compileQueryWords(["c250"]).partialWords,
  );
  expect(compileQueryWords(["g", "350"]).partialWords[0]).not.toContain("3500");
  expect(compileQueryWords(["c", "350"]).partialWords[0]).not.toContain("3500");
  expect(compileQueryWords(["c", "250"]).partialWords[0]).not.toContain("2500");

  // hasCodeUnit is symmetric between joined and spaced forms and false for plain words/VINs.
  expect(compileQueryWords(["g35"]).hasCodeUnit).toBe(true);
  expect(compileQueryWords(["g", "35"]).hasCodeUnit).toBe(true);
  expect(compileQueryWords(["a4"]).hasCodeUnit).toBe(true);
  expect(compileQueryWords(["a", "4"]).hasCodeUnit).toBe(true);
  expect(compileQueryWords(["crv"]).hasCodeUnit).toBe(true);
  expect(compileQueryWords(["cr", "v"]).hasCodeUnit).toBe(true);
  expect(compileQueryWords(["300c"]).hasCodeUnit).toBe(true);
  expect(compileQueryWords(["300", "c"]).hasCodeUnit).toBe(true);
  expect(compileQueryWords(["honda", "civic"]).hasCodeUnit).toBe(false);
  expect(compileQueryWords(["1gchg35r021200007"]).hasCodeUnit).toBe(false);

  // Default adjacentSplits=true omits unordered [digits, suffix] from search_tokens for dl codes
  // and pairs split trim matching with ordered guards; adjacentSplits=false keeps unordered splits.
  expect(buildSearchTokenGroups(["300c"])).toEqual([["300c"]]);
  expect(buildSearchTokenGroups(["300", "c"])).toEqual([["300c"]]);
  expect(buildSearchTokenGroups(["300c"], { adjacentSplits: false })).toEqual([
    ["300c"],
    ["300", "c"],
  ]);
  expect(compileQueryWords(["300c"]).guardedTokenGroups).toEqual([
    { tokens: ["300", "c"], orderedPairs: [{ digits: "300", suffix: "c" }] },
  ]);

  // Spaced 4-digit truck ratings stay unglued while joined 2500hd still splits.
  expect(
    compileQueryWords(["silverado", "2500", "hd"], { adjacentSplits: false }).strictWords,
  ).toEqual(["silverado", "(2500 | -2500)", "hd"]);
  expect(compileQueryWords(["silverado", "2500hd"], { adjacentSplits: false }).strictWords).toEqual(
    ["silverado", "(2500hd | ((2500 | -2500) & hd))"],
  );
  expect(
    compileQueryWords(["chrysler", "300", "s"], { adjacentSplits: false }).strictWords,
  ).toEqual(["chrysler", "(300s | ((300 | -300) & s))"]);
  expect(compileQueryWords(["c", "300"], { adjacentSplits: false }).strictWords).toEqual([
    "(c300 | (c & (300 | -300)))",
  ]);

  // Strict guards: model years, make names/nicknames, and 3+ letter words must never glue.
  const ungluedCases: ReadonlyArray<readonly string[]> = [
    ["is", "2001"],
    ["c", "1998"],
    ["g", "2005"],
    ["bmw", "2008"],
    ["civic", "2012"],
    ["2005", "g"],
    ["1998", "c"],
    ["mb", "300"],
    ["vw", "1500"],
    ["mg", "1500"],
    ["black", "300"],
    ["chrysler", "300"],
    ["ford", "150"],
    ["mazda", "3"],
    ["bmw", "3"],
    ["door", "4"],
    ["series", "3"],
    ["mark", "8"],
    ["red", "2500"],
  ];

  for (const terms of ungluedCases) {
    const compiled = compileQueryWords(terms);
    const glued = terms.join("");
    expect(compiled.exactWords.join(" ")).not.toContain(glued);
    expect(compiled.strictWords.join(" ")).not.toContain(glued);
    expect(compiled.tokenGroups.every((group) => !group.includes(glued))).toBe(true);
    expect(compiled.exactWords).toHaveLength(terms.length);
  }
});

test("terms separated by an OR group, exclusion, or field condition are never glued", () => {
  const legacyOr = Effect.runSync(guestText("is (es OR lexus) 300", false, true));
  expect(legacyOr.words).toEqual(["is", "300"]);
  expect([...legacyOr.wordBreaks]).toEqual([1]);

  const compiledOr = compileQueryWords(legacyOr.words, { breaks: legacyOr.wordBreaks });
  expect(compiledOr.exactWords).toEqual(["is", "(300:* | -300:*)"]);
  expect(compiledOr.strictWords).toEqual(["is", "(300 | -300)"]);
  expect(compiledOr.tokenGroups).toEqual([["is", "300"]]);

  const exprOr = Effect.runSync(guestText("is (es OR lexus) 300", true, true));
  expect(exprOr.words).toEqual(["is", "300"]);
  expect([...exprOr.wordBreaks]).toEqual([1]);

  const excludedBetween = Effect.runSync(guestText("is -red 300", false, true));
  expect(excludedBetween.words).toEqual(["is", "300"]);
  expect([...excludedBetween.wordBreaks]).toEqual([1]);

  // Adjacent terms before an OR group still glue normally.
  const adjacentBeforeOr = Effect.runSync(guestText("is 300 (red OR blue)", false, true));
  expect(adjacentBeforeOr.words).toEqual(["is", "300"]);
  expect([...adjacentBeforeOr.wordBreaks]).toEqual([]);
  expect(
    compileQueryWords(adjacentBeforeOr.words, { breaks: adjacentBeforeOr.wordBreaks }).strictWords,
  ).toEqual(["(is300 | (is <-> (300 | -300)))"]);
});

test("isSingleWordMakeTerm keeps broad single-word makes narrow and allows trim/model lookups", () => {
  for (const make of ["ford", "chevy", "chevrolet", "toyota", "honda", "bmw", "vw", "mb", "volvo"])
    expect(isSingleWordMakeTerm(make)).toBe(true);

  for (const other of ["civic", "lariat", "gxp", "denali", "c230", "f150", "mustang"])
    expect(isSingleWordMakeTerm(other)).toBe(false);
});

test("buildSearchTokenGroups expands aliases and split codes with a bounded cap without dropping unjoined variants", () => {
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

  const fourCodes = buildSearchTokenGroups(["f150", "k1500", "cx5", "es350"]);
  expect(fourCodes.length).toBeLessThanOrEqual(8);
  expect(fourCodes).toContainEqual(["f150", "k1500", "cx5", "es350"]);
  expect(fourCodes).toContainEqual(["f", "150", "k", "1500", "cx", "5", "es", "350"]);

  const multiCode = buildSearchTokenGroups(["silverado", "1500", "ls", "z71", "c1500"]);
  expect(multiCode.length).toBeLessThanOrEqual(8);
  expect(multiCode).toContainEqual(["silverado", "1500", "ls", "z71", "c1500"]);
  expect(multiCode).toContainEqual(["silverado", "1500", "ls", "z71", "c"]);

  const fiveCodes = buildSearchTokenGroups(["silverado", "1500", "ls", "z71", "c1500", "k1500"]);
  expect(fiveCodes.length).toBeLessThanOrEqual(8);
  expect(fiveCodes).toContainEqual(["silverado", "1500", "ls", "z71", "c1500", "k1500"]);
  expect(fiveCodes).toContainEqual(["silverado", "1500", "ls", "z", "71", "c", "k"]);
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
  yield* sql`CREATE TABLE search.default_count_receipt (singleton boolean PRIMARY KEY, valid boolean NOT NULL, groups jsonb)`;
  yield* sql`INSERT INTO search.default_count_receipt
    SELECT true,true,jsonb_agg(to_jsonb(f)) FROM (
      SELECT source,service,sum(vehicles) AS vehicles FROM search.yard_point GROUP BY source,service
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

test("spaced and joined alphanumeric model queries return identical sets across search and alerts without alert bursts", async () => {
  const spacedCatalog = [
    fixture(101, {
      make: "Lexus",
      model: "IS300",
      source_model: "IS300",
      year: 2001,
      trim: "300",
      color: "Silver",
    }),
    fixture(102, {
      make: "Lexus",
      model: "IS 300",
      source_model: "IS 300",
      year: 2003,
      trim: "Base",
      color: "Black",
      source: "allied",
    }),
    fixture(103, { make: "Lexus", model: "RX350", source_model: "RX350", year: 2010, trim: "350" }),
    fixture(104, {
      make: "Lexus",
      model: "RX 350",
      source_model: "RX 350",
      year: 2012,
      trim: "Base",
      source: "allied",
    }),
    fixture(105, {
      make: "Mercedes-Benz",
      model: "C-Class",
      source_model: "C-CLASS",
      year: 2011,
      trim: "C300",
    }),
    fixture(106, {
      make: "Mercedes-Benz",
      model: "C-Class",
      source_model: "C300",
      year: 2013,
      trim: "C300 4-MATIC",
      source: "allied",
    }),
    fixture(107, {
      make: "Lexus",
      model: "ES300",
      source_model: "ES300",
      year: 2000,
      trim: "300",
    }),
    fixture(108, {
      make: "Lexus",
      model: "ES 300",
      source_model: "ES 300",
      year: 2002,
      trim: "Base",
      source: "allied",
    }),
    fixture(109, { make: "Infiniti", model: "G35", source_model: "G35", year: 2006, trim: "Base" }),
    fixture(110, {
      make: "Chevrolet",
      model: "G-Series",
      source_model: "EXPRESS 3500 VAN",
      year: 1996,
      trim: null,
      source: "allied",
    }),
    fixture(111, { make: "BMW", model: "328i", source_model: "328I", year: 2011, trim: "xDrive" }),
    fixture(112, {
      make: "BMW",
      model: "328i",
      source_model: "328",
      year: 2009,
      trim: "I",
      source: "allied",
    }),
    fixture(113, { make: "BMW", model: "328xi", source_model: "328XI", year: 2008, trim: null }),
    fixture(114, { make: "Nissan", model: "350Z", source_model: "350Z", year: 2005, trim: null }),
    fixture(115, { make: "Nissan", model: "240SX", source_model: "240SX", year: 1995, trim: null }),
    fixture(116, {
      make: "Lexus",
      model: "ES300H",
      source_model: "ES300H",
      year: 2014,
      trim: "300h",
    }),
    fixture(117, { make: "Mazda", model: "B2200", source_model: "B2200", year: 1991, trim: null }),
    fixture(118, { make: "Honda", model: "CRV", source_model: "CRV", year: 2008, trim: "EX" }),
    fixture(119, { make: "Honda", model: "CR-V", source_model: "CR-V", year: 2012, trim: "LX" }),
    fixture(120, {
      make: "Chrysler",
      model: "300",
      source_model: "300",
      year: 2011,
      color: "Black",
    }),
    fixture(121, { make: "Mazda", model: "3", source_model: "3", year: 2014, color: "Red" }),
    fixture(122, {
      make: "Chevrolet",
      model: "Silverado 2500",
      source_model: "SILVERADO 2500",
      year: 2007,
      color: "Red",
    }),
    fixture(123, {
      make: "Lexus",
      model: "IS300",
      source_model: "IS300",
      year: 2004,
      trim: "300",
      color: "Red",
      first_seen_at: (checkedSecond + 10) * 1000,
    }),
    // P1-1 regression fixtures: 300c / 300m / 500l / g35 false-positive guards
    fixture(124, {
      make: "Chrysler",
      model: "300C",
      source_model: "300C",
      year: 2007,
      color: "Silver",
    }),
    fixture(125, {
      make: "Chrysler",
      model: "300",
      source_model: "300",
      year: 2010,
      trim: "C",
      color: "White",
    }),
    fixture(126, {
      make: "Mercedes-Benz",
      model: "300",
      source_model: "300",
      year: 1991,
      color: "Silver",
    }),
    fixture(127, {
      make: "Fiat",
      model: "500",
      source_model: "500 LOUNGE",
      year: 2013,
      trim: "Lounge",
      color: "White",
    }),
    fixture(128, {
      make: "Chevrolet",
      model: "G-Series",
      source_model: "G-3500 VAN",
      year: 2002,
      trim: null,
      color: "White",
    }),
    fixture(129, {
      make: "Chrysler",
      model: "300",
      source_model: "300",
      year: 2013,
      color: "Gray",
      first_seen_at: (checkedSecond + 10) * 1000,
    }),
    fixture(130, {
      make: "Chrysler",
      model: "300C",
      source_model: "300C",
      year: 2014,
      color: "Black",
      first_seen_at: (checkedSecond + 10) * 1000,
    }),
    // P1-2 search-as-you-type & BMW 328 parity fixtures
    fixture(131, {
      make: "BMW",
      model: "328",
      source_model: "328",
      year: 2010,
      trim: "Base",
      engine: "3.0L I6",
      color: "Silver",
    }),
    fixture(132, {
      make: "BMW",
      model: "328d",
      source_model: "328D",
      year: 2014,
      trim: null,
      color: "White",
    }),
    fixture(133, {
      make: "Chevrolet",
      model: "Silverado 1500",
      source_model: "SILVERADO 1500 PICKUP",
      year: 2008,
      trim: "LS",
      color: "Black",
    }),
    fixture(134, {
      make: "Chevrolet",
      model: "Silverado 1500",
      source_model: "SILVERADO 1500",
      year: 2009,
      trim: "LT",
      color: "Blue",
    }),
    fixture(135, {
      make: "Chevrolet",
      model: "Silverado 2500",
      source_model: "SILVERADO 2500 PICKUP",
      year: 2008,
      trim: "HD",
      color: "White",
    }),
    fixture(136, {
      make: "Chevrolet",
      model: "Silverado 1500",
      source_model: "C1500",
      year: 2005,
      trim: "LS Z71",
      color: "White",
    }),
    fixture(137, {
      make: "Ram",
      model: "1500",
      source_model: "RAM 1500 QUAD CAB",
      year: 2012,
      trim: "ST",
      color: "Gray",
    }),
    fixture(138, {
      make: "Ford",
      model: "F-150",
      source_model: "F-150",
      year: 2015,
      trim: "XLT",
      color: "Red",
    }),
    fixture(139, {
      make: "Ford",
      model: "F-150",
      source_model: "F-150",
      year: 2016,
      trim: "Lariat",
      color: "Black",
    }),
    fixture(140, {
      make: "Ford",
      model: "F-150",
      source_model: "F-150",
      year: 2017,
      trim: "XL",
      color: "White",
    }),
    fixture(141, {
      make: "Ford",
      model: "Mustang GT",
      source_model: "MUSTANG GT",
      year: 2006,
      trim: "Base",
      color: "Red",
    }),
    fixture(142, {
      make: "Ford",
      model: "Mustang GT",
      source_model: "MUSTANG GT",
      year: 2007,
      trim: "Base",
      color: "Black",
    }),
    fixture(143, {
      make: "Nissan",
      model: "GT-R",
      source_model: "GT-R",
      year: 2010,
      trim: "Base",
      color: "White",
    }),
    // Round 2 P1-1 / P1-2 / P2 fixtures:
    // Mercedes C/E/S-Class decoys that must NOT match 300c / 300e / 500s / 550s
    fixture(144, {
      make: "Mercedes-Benz",
      model: "C-Class",
      source_model: "C 300",
      year: 2012,
      trim: null,
      color: "Silver",
    }),
    fixture(145, {
      make: "Mercedes-Benz",
      model: "C-Class",
      source_model: "C-CLASS",
      year: 2014,
      trim: "300",
      color: "Black",
      first_seen_at: (checkedSecond + 10) * 1000,
    }),
    fixture(146, {
      make: "Mercedes-Benz",
      model: "C-Class",
      source_model: "C-CLASS",
      year: 2015,
      trim: "300 4MATIC",
      color: "White",
    }),
    fixture(147, {
      make: "Mercedes-Benz",
      model: "E-Class",
      source_model: "E-CLASS",
      year: 2017,
      trim: "300",
      color: "Gray",
      first_seen_at: (checkedSecond + 10) * 1000,
    }),
    fixture(148, {
      make: "Mercedes-Benz",
      model: "S-Class",
      source_model: "S-CLASS",
      year: 2006,
      trim: "500",
      color: "Black",
    }),
    fixture(149, {
      make: "Mercedes-Benz",
      model: "S-Class",
      source_model: "S-CLASS",
      year: 2010,
      trim: "550",
      color: "Silver",
    }),
    // BMW 328 parity decoys (Ivory, 328 IS) + plain Chrysler 300 colors (Champagne, Maroon) + Violet CR-Z
    fixture(150, {
      make: "BMW",
      model: "328",
      source_model: "328",
      year: 2010,
      trim: "Base",
      engine: "3.0L I6",
      color: "Ivory",
    }),
    fixture(151, {
      make: "BMW",
      model: "328 IS",
      source_model: "328 IS",
      year: 1998,
      trim: null,
      color: "Black",
    }),
    fixture(152, {
      make: "Honda",
      model: "CR-Z",
      source_model: "CR-Z",
      year: 2013,
      trim: "EX",
      color: "Violet",
    }),
    fixture(153, {
      make: "Chrysler",
      model: "300",
      source_model: "300",
      year: 2012,
      trim: "Limited",
      color: "Champagne",
    }),
    fixture(154, {
      make: "Chrysler",
      model: "300",
      source_model: "300",
      year: 2013,
      trim: "Touring",
      color: "Maroon",
    }),
    // Adjacent Silverado 2500 HD row alongside non-adjacent 135
    fixture(155, {
      make: "Chevrolet",
      model: "Silverado 2500",
      source_model: "SILVERADO 2500 HD",
      year: 2009,
      trim: "LT",
      color: "Silver",
    }),
    // Partial-year search-as-you-type fixtures (with intervening sourceModel tokens before year)
    fixture(156, {
      make: "Ford",
      model: "Mustang GT",
      source_model: "MUSTANG",
      year: 2016,
      trim: "Base",
      color: "Blue",
    }),
    fixture(157, {
      make: "Honda",
      model: "Civic Si",
      source_model: "CIVIC",
      year: 2012,
      trim: "Si",
      color: "Red",
    }),
    fixture(158, {
      make: "Volkswagen",
      model: "Golf R",
      source_model: "GOLF R 4DR",
      year: 2016,
      trim: "Base",
      color: "Blue",
    }),
    // Mercedes C 300 with duplicated sourceModel in trim (must still be excluded by 300c)
    fixture(159, {
      make: "Mercedes-Benz",
      model: "C-Class",
      source_model: "C 300",
      year: 2013,
      trim: "C 300",
      color: "White",
    }),
    // Round 3 P1-1 / Review B P1: cross-field `model || ' ' || sourceModel` decoys
    // ("c 300 c 300", "e 300 e 300", "s 500 s 500", "s 550 s 550") + real spaced "300 C | 300 C"
    fixture(160, {
      make: "Mercedes-Benz",
      model: "C 300",
      source_model: "C 300",
      year: 2014,
      trim: null,
      color: "Silver",
      first_seen_at: (checkedSecond + 10) * 1000,
    }),
    fixture(161, {
      make: "Mercedes-Benz",
      model: "C 300",
      source_model: "C CLASS",
      year: 2014,
      trim: "C 300",
      color: "Black",
      first_seen_at: (checkedSecond + 10) * 1000,
    }),
    fixture(162, {
      make: "Mercedes-Benz",
      model: "E 300",
      source_model: "E 300",
      year: 2017,
      trim: null,
      color: "Gray",
      first_seen_at: (checkedSecond + 10) * 1000,
    }),
    fixture(163, {
      make: "Mercedes-Benz",
      model: "S 500",
      source_model: "S 500",
      year: 2005,
      trim: null,
      color: "Black",
      first_seen_at: (checkedSecond + 10) * 1000,
    }),
    fixture(164, {
      make: "Mercedes-Benz",
      model: "S 550",
      source_model: "S 550",
      year: 2011,
      trim: null,
      color: "White",
      first_seen_at: (checkedSecond + 10) * 1000,
    }),
    fixture(165, {
      make: "Chrysler",
      model: "300 C",
      source_model: "300 C",
      year: 2008,
      trim: null,
      color: "Silver",
      first_seen_at: (checkedSecond + 10) * 1000,
    }),
    // Round 3 P1-3: number + multi-word trim rows (must match both search and alerts)
    fixture(166, {
      make: "Chrysler",
      model: "200",
      source_model: "200",
      year: 2013,
      trim: "4dr Sdn LX",
      color: "Silver",
    }),
    fixture(167, {
      make: "Mazda",
      model: "626",
      source_model: "626",
      year: 2001,
      trim: "4dr Sdn LX",
      color: "Green",
    }),
    fixture(168, {
      make: "Volvo",
      model: "240",
      source_model: "240",
      year: 1991,
      trim: "4dr DL",
      color: "Blue",
    }),
    fixture(169, {
      make: "Saab",
      model: "900",
      source_model: "900",
      year: 1997,
      trim: "Turbo SE",
      color: "Black",
    }),
    // Round 4 P1-3 / Review B P3: spaced dl codes stored only in trim + Mercedes C-Class trim "C 300" decoy
    fixture(170, {
      make: "BMW",
      model: "3-Series",
      source_model: "3 SERIES",
      year: 2010,
      trim: "328 i",
      color: "Silver",
    }),
    fixture(171, {
      make: "BMW",
      model: "3-Series",
      source_model: "3 SERIES",
      year: 2008,
      trim: "328 xi",
      color: "Gray",
    }),
    fixture(172, {
      make: "Chevrolet",
      model: "C1500",
      source_model: "C1500",
      year: 1990,
      trim: "454 SS",
      color: "Black",
    }),
    fixture(173, {
      make: "Mercedes-Benz",
      model: "C-Class",
      source_model: "C-CLASS",
      year: 2014,
      trim: "C 300",
      color: "Silver",
      first_seen_at: (checkedSecond + 10) * 1000,
    }),
  ];

  await Effect.runPromise(
    Effect.gen(function* () {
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
        FROM jsonb_array_elements(${JSON.stringify(spacedCatalog)}::jsonb) AS card`;
      yield* sql`ALTER TABLE search.vehicle ALTER COLUMN engine_specs SET DEFAULT '{}'`;
      yield* sql`ALTER TABLE search.vehicle ALTER COLUMN location_code SET DEFAULT 'example'`;
      yield* addPackedSearchCards;
      yield* indexGuestPhraseFields;
      yield* createYardPoints;
      yield* createVehicleMatch;
      yield* sql`CREATE TABLE search.default_count_receipt (singleton boolean PRIMARY KEY, valid boolean NOT NULL, groups jsonb)`;

      const run = (q: string) =>
        searchDashboard(new URLSearchParams({ q, yardTypes: "all" }), checkedSecond * 1000, {
          tier: "full",
          hiddenSources: [],
        });

      const pairs: ReadonlyArray<readonly [string, string, readonly number[]]> = [
        ["is300", "is 300", [101, 102, 123]],
        ["rx350", "rx 350", [103, 104]],
        ["mercedes c300", "mercedes c 300", [105, 106, 144, 145, 146, 159, 160, 161, 173]],
        ["lexus es300", "lexus es 300", [107, 108, 116]],
        ["g35", "g 35", [109]],
        ["bmw 328i", "bmw 328 i", [111, 112, 170]],
        ["chrysler 300c", "chrysler 300 c", [124, 125, 130, 165]],
        ["f150", "f 150", [138, 139, 140]],
        ["328xi", "328 xi", [113, 171]],
        ["bmw 328xi", "bmw 328 xi", [113, 171]],
        ["454ss", "454 ss", [172]],
        ["350z", "350 z", [114]],
        ["240sx", "240 sx", [115]],
        ["es300h", "es 300 h", [116]],
        ["b2200", "b 2200", [117]],
        ["crv", "cr v", [118, 119]],
      ];

      for (const [joined, spaced, expectedIds] of pairs) {
        const [a, b] = [yield* run(joined), yield* run(spaced)];
        const aVins = a.hits.map((h) => String(h.vin)).sort();
        const bVins = b.hits.map((h) => String(h.vin)).sort();
        expect([joined, aVins]).toEqual([joined, expectedIds.map(vin).sort()]);
        expect([spaced, bVins]).toEqual([spaced, aVins]);
        expect(b.nbHits).toBe(a.nbHits);

        // Exact parity holds across matchAlert too (never matching Ivory 328, 328 IS, Violet CR-Z,
        // plain Chrysler 300s in Black/Champagne/Maroon, or Mercedes C-Class on 300c).
        const [alertA, alertB] = [
          yield* matchAlert(
            yield* Schema.decodeUnknownEffect(AlertRequest)(
              {
                query: joined,
                filters: {},
                hiddenSources: [],
                lastCheckedAtMs: null,
                checkedThroughMs: (checkedSecond + 20) * 1000,
              },
              { onExcessProperty: "error" },
            ),
          ),
          yield* matchAlert(
            yield* Schema.decodeUnknownEffect(AlertRequest)(
              {
                query: spaced,
                filters: {},
                hiddenSources: [],
                lastCheckedAtMs: null,
                checkedThroughMs: (checkedSecond + 20) * 1000,
              },
              { onExcessProperty: "error" },
            ),
          ),
        ];

        expect([joined, alertA.vehicles.map((v) => v.vin).sort()]).toEqual([
          joined,
          expectedIds.map(vin).sort(),
        ]);
        expect([spaced, alertB.vehicles.map((v) => v.vin).sort()]).toEqual([
          spaced,
          alertA.vehicles.map((v) => v.vin).sort(),
        ]);
      }

      // P1-1 / P1-2 / R3 P1-1 regression checks: per-field dl matching never matches Mercedes
      // C 300 / C-Class / E 300 / E-Class / S 500 / S 550 / S-Class (even with duplicated
      // `model` + `sourceModel` like "C 300 | C 300"), while still matching Chrysler 300C,
      // Chrysler 300 C | 300 C (165), and Chrysler 300 with trim C (125).
      expect((yield* run("300c")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [124, 125, 130, 165].map(vin).sort(),
      );
      expect((yield* run("300 c")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [124, 125, 130, 165].map(vin).sort(),
      );
      expect((yield* run("chrysler 300c")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [124, 125, 130, 165].map(vin).sort(),
      );
      expect((yield* run("chrysler 300 c")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [124, 125, 130, 165].map(vin).sort(),
      );
      expect((yield* run("300e")).hits).toEqual([]);
      expect((yield* run("300 e")).hits).toEqual([]);
      expect((yield* run("mercedes 300e")).hits).toEqual([]);
      expect((yield* run("500s")).hits).toEqual([]);
      expect((yield* run("500 s")).hits).toEqual([]);
      expect((yield* run("550s")).hits).toEqual([]);
      expect((yield* run("550 s")).hits).toEqual([]);
      expect((yield* run("300m")).hits).toEqual([]);
      expect((yield* run("500l")).hits).toEqual([]);

      // R3 P1-3 regression checks: number + multi-word trim searches & alerts match cleanly.
      for (const [q, expectedId] of [
        ["chrysler 200 lx", 166],
        ["mazda 626 lx", 167],
        ["volvo 240 dl", 168],
        ["saab 900 se", 169],
      ] as const) {
        const searchRes = yield* run(q);
        expect([q, searchRes.hits.map((h) => String(h.vin))]).toEqual([q, [vin(expectedId)]]);

        const alertRes = yield* matchAlert(
          yield* Schema.decodeUnknownEffect(AlertRequest)(
            {
              query: q,
              filters: {},
              hiddenSources: [],
              lastCheckedAtMs: null,
              checkedThroughMs: (checkedSecond + 20) * 1000,
            },
            { onExcessProperty: "error" },
          ),
        );

        expect([q, alertRes.vehicles.map((v) => v.vin)]).toEqual([q, [vin(expectedId)]]);
      }

      // "g 35" and "g35" find Infiniti G35 (109) and never match Chevrolet G-Series 3500 / G-3500 vans (110, 128).
      for (const q of ["g35", "g 35"]) {
        const g35Res = yield* searchDashboard(new URLSearchParams({ q }), checkedSecond * 1000, {
          tier: "full",
          hiddenSources: [],
        });

        expect(g35Res.nbHits).toBe(1);
        expect(g35Res.extraFullServiceCount).toBe(0);
        expect(g35Res.hits.map((h) => String(h.vin))).toEqual([vin(109)]);
      }

      // Search-as-you-type checks: trailing 1-2 letter prefixes, partial years after short trims,
      // and partial 4-digit truck-rating codes resolve cleanly.
      expect((yield* run("silverado 1500 bl")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [133, 134].map(vin).sort(),
      );
      expect((yield* run("f150 r")).hits.map((h) => String(h.vin))).toEqual([vin(138)]);
      expect((yield* run("f150 b")).hits.map((h) => String(h.vin))).toEqual([vin(139)]);
      expect((yield* run("is300 r")).hits.map((h) => String(h.vin))).toEqual([vin(123)]);
      expect((yield* run("mustang gt r")).hits.map((h) => String(h.vin))).toEqual([vin(141)]);
      expect((yield* run("nissan gt r")).hits.map((h) => String(h.vin))).toEqual([vin(143)]);

      // Review B P2: partial model years after short trims/submodels (with intervening sourceModel)
      expect((yield* run("mustang gt 2")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [141, 142, 156].map(vin).sort(),
      );
      expect((yield* run("mustang gt 20")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [141, 142, 156].map(vin).sort(),
      );
      expect((yield* run("mustang gt 200")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [141, 142].map(vin).sort(),
      );
      expect((yield* run("civic si 20")).hits.map((h) => String(h.vin))).toEqual([vin(157)]);
      expect((yield* run("golf r 20")).hits.map((h) => String(h.vin))).toEqual([vin(158)]);

      // Review A P2-2: partial 4-digit truck-rating codes keep finding trucks in fallback
      expect((yield* run("silverado 2500h")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [122, 135, 155].map(vin).sort(),
      );
      expect((yield* run("silverado 1500l")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [133, 134, 136].map(vin).sort(),
      );
      expect((yield* run("silverado 1500s")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [133, 134, 136].map(vin).sort(),
      );
      expect((yield* run("ram 1500q")).hits.map((h) => String(h.vin))).toEqual([vin(137)]);

      // Non-adjacent trims alongside adjacent "2500 HD" row + multi-code token group queries
      expect((yield* run("silverado 2500 hd")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [135, 155].map(vin).sort(),
      );
      expect((yield* run("silverado 1500 ls")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [133, 136].map(vin).sort(),
      );
      expect((yield* run("ram 1500 st")).hits.map((h) => String(h.vin))).toEqual([vin(137)]);
      expect((yield* run("silverado 1500 ls z71 c1500")).hits.map((h) => String(h.vin))).toEqual([
        vin(136),
      ]);

      // OR-group separation: "is (es OR lexus) 300" must NOT glue "is" and "300" into "is300"
      expect((yield* run("is (es OR lexus) 300")).hits.map((h) => String(h.vin))).toEqual([
        vin(102),
      ]);

      // Guard cases: years and ordinary multi-letter words never glue.
      expect((yield* run("is 2001 -red")).hits.map((h) => String(h.vin))).toEqual([]);
      expect((yield* run("chrysler 300")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [120, 124, 125, 129, 130, 153, 154, 165].map(vin).sort(),
      );
      expect((yield* run("black 300")).hits.map((h) => String(h.vin)).sort()).toEqual(
        [102, 120, 130, 145, 161].map(vin).sort(),
      );
      expect((yield* run("mazda 3")).hits.map((h) => String(h.vin))).toEqual([vin(121)]);
      expect((yield* run("red 2500")).hits.map((h) => String(h.vin))).toEqual([vin(122)]);

      // Alert safety proof: vehicles already in yards at or before lastCheckedAtMs never fire
      // an alert burst even after spaced query compilation expands to match joined models.
      const baseReq = yield* Schema.decodeUnknownEffect(AlertRequest)(
        {
          query: "is 300",
          filters: {},
          hiddenSources: [],
          lastCheckedAtMs: checkedSecond * 1000,
          checkedThroughMs: checkedSecond * 1000,
        },
        { onExcessProperty: "error" },
      );

      const noBackfillBurst = yield* matchAlert(baseReq);
      expect(noBackfillBurst.matchedCount).toBe(0);
      expect(noBackfillBurst.vehicles).toEqual([]);

      // Only the genuinely new arrival (123, first_seen = checkedSecond + 10) fires when checkedThrough advances.
      const nextWindow = yield* matchAlert({
        ...baseReq,
        checkedThroughMs: (checkedSecond + 20) * 1000,
      });

      expect(nextWindow.matchedCount).toBe(1);
      expect(nextWindow.vehicles.map((v) => v.vin)).toEqual([vin(123)]);

      // P1-1 / P1-2 / R3 P1-1 alert regression: "300c" fires ONLY for the newly arrived Chrysler
      // 300C (130) and Chrysler 300 C | 300 C (165), emitting 0 alerts for the newly arrived plain
      // Chrysler 300 (129) or Mercedes C 300 / C-Class rows (145, 160, 161).
      const c300Alert = yield* matchAlert(
        yield* Schema.decodeUnknownEffect(AlertRequest)(
          {
            query: "300c",
            filters: {},
            hiddenSources: [],
            lastCheckedAtMs: checkedSecond * 1000,
            checkedThroughMs: (checkedSecond + 20) * 1000,
          },
          { onExcessProperty: "error" },
        ),
      );

      expect(c300Alert.matchedCount).toBe(2);
      expect(c300Alert.vehicles.map((v) => v.vin).sort()).toEqual([130, 165].map(vin).sort());

      // Unbounded initial snapshot for "300c" matches Chrysler 300C (124, 130), Chrysler 300 C
      // (165), and Chrysler 300 trim C (125), never Mercedes C 300 / C-Class (144-146, 159-161).
      const c300Initial = yield* matchAlert(
        yield* Schema.decodeUnknownEffect(AlertRequest)(
          {
            query: "300c",
            filters: {},
            hiddenSources: [],
            lastCheckedAtMs: null,
            checkedThroughMs: (checkedSecond + 20) * 1000,
          },
          { onExcessProperty: "error" },
        ),
      );

      expect(c300Initial.vehicles.map((v) => v.vin).sort()).toEqual(
        [124, 125, 130, 165].map(vin).sort(),
      );

      // Alert-path P1-1 / P1-2 / R3 P1-1 checks: 300m, 500l, 300e, 300 e, mercedes 300e, 500s,
      // 500 s, 550s, 550 s emit 0 alerts (never alerting on Mercedes E 300 / E-Class / S 500 /
      // S 550 / S-Class).
      for (const emptyAlertQuery of [
        "300m",
        "500l",
        "300e",
        "300 e",
        "mercedes 300e",
        "500s",
        "500 s",
        "550s",
        "550 s",
      ]) {
        const res = yield* matchAlert(
          yield* Schema.decodeUnknownEffect(AlertRequest)(
            {
              query: emptyAlertQuery,
              filters: {},
              hiddenSources: [],
              lastCheckedAtMs: null,
              checkedThroughMs: (checkedSecond + 20) * 1000,
            },
            { onExcessProperty: "error" },
          ),
        );

        expect([emptyAlertQuery, res.matchedCount]).toEqual([emptyAlertQuery, 0]);
      }

      for (const g35AlertQuery of ["g35", "g 35"]) {
        const res = yield* matchAlert(
          yield* Schema.decodeUnknownEffect(AlertRequest)(
            {
              query: g35AlertQuery,
              filters: {},
              hiddenSources: [],
              lastCheckedAtMs: null,
              checkedThroughMs: (checkedSecond + 20) * 1000,
            },
            { onExcessProperty: "error" },
          ),
        );

        expect([g35AlertQuery, res.vehicles.map((v) => v.vin)]).toEqual([
          g35AlertQuery,
          [vin(109)],
        ]);
      }
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);

test("g 35/g35 and 3-digit codes (g 350, c 350, c 250) exclude 4-digit Chevrolet G-3500/C-3500/C-2500 rows", async () => {
  const vanOnlyCatalog = [
    fixture(201, {
      make: "Chevrolet",
      model: "G-Series",
      source_model: "G-3500 VAN",
      year: 2002,
      trim: null,
      color: "White",
    }),
    fixture(202, {
      make: "Chevrolet",
      model: "G-Series",
      source_model: "EXPRESS 3500 VAN",
      year: 1998,
      trim: null,
      color: "Silver",
    }),
    fixture(203, {
      make: "Chevrolet",
      model: "G-3500",
      source_model: "G-3500",
      year: 2004,
      trim: null,
      color: "White",
    }),
    fixture(204, {
      make: "Chevrolet",
      model: "C-3500",
      source_model: "C-3500",
      year: 1996,
      trim: "Cheyenne",
      color: "Blue",
    }),
    fixture(205, {
      make: "Chevrolet",
      model: "C-2500",
      source_model: "C-2500",
      year: 1995,
      trim: "Silverado",
      color: "Red",
    }),
  ];

  await Effect.runPromise(
    Effect.gen(function* () {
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
        FROM jsonb_array_elements(${JSON.stringify(vanOnlyCatalog)}::jsonb) AS card`;
      yield* sql`ALTER TABLE search.vehicle ALTER COLUMN engine_specs SET DEFAULT '{}'`;
      yield* sql`ALTER TABLE search.vehicle ALTER COLUMN location_code SET DEFAULT 'example'`;
      yield* addPackedSearchCards;
      yield* indexGuestPhraseFields;
      yield* createYardPoints;
      yield* createVehicleMatch;
      yield* sql`CREATE TABLE search.default_count_receipt (singleton boolean PRIMARY KEY, valid boolean NOT NULL, groups jsonb)`;

      for (const q of ["g35", "g 35", "g350", "g 350", "c350", "c 350", "c250", "c 250"]) {
        const res = yield* searchDashboard(
          new URLSearchParams({ q, yardTypes: "all" }),
          checkedSecond * 1000,
          { tier: "full", hiddenSources: [] },
        );

        expect([q, res.nbHits, res.hits]).toEqual([q, 0, []]);

        const alert = yield* matchAlert(
          yield* Schema.decodeUnknownEffect(AlertRequest)(
            {
              query: q,
              filters: {},
              hiddenSources: [],
              lastCheckedAtMs: null,
              checkedThroughMs: (checkedSecond + 20) * 1000,
            },
            { onExcessProperty: "error" },
          ),
        );

        expect([q, alert.matchedCount]).toEqual([q, 0]);
      }
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);

test("dl zero-hit fallback stays symmetric against reversed Mercedes models and uses exact_terms GIN index", async () => {
  const zeroMatchCatalog = [
    fixture(301, {
      make: "Mercedes-Benz",
      model: "SL 500",
      source_model: "SL 500",
      year: 2003,
      trim: null,
      color: "Silver",
    }),
    fixture(302, {
      make: "Mercedes-Benz",
      model: "SL-Class",
      source_model: "SL-CLASS",
      year: 2004,
      trim: "500",
      color: "Black",
    }),
    fixture(303, {
      make: "Mercedes-Benz",
      model: "S 500",
      source_model: "S 500",
      year: 2005,
      trim: null,
      color: "White",
    }),
    fixture(304, {
      make: "Mercedes-Benz",
      model: "C 300",
      source_model: "C 300",
      year: 2013,
      trim: null,
      color: "Black",
    }),
    fixture(305, {
      make: "Mercedes-Benz",
      model: "C-Class",
      source_model: "C 300",
      year: 2014,
      trim: "C 300",
      color: "Silver",
    }),
    fixture(306, {
      make: "Mercedes-Benz",
      model: "C-Class",
      source_model: "C-CLASS",
      year: 2015,
      trim: "300",
      color: "White",
    }),
    fixture(307, {
      make: "Mercedes-Benz",
      model: "E 300",
      source_model: "E 300",
      year: 2017,
      trim: null,
      color: "Gray",
    }),
    fixture(308, {
      make: "Mercedes-Benz",
      model: "E-Class",
      source_model: "E-CLASS",
      year: 2018,
      trim: "300",
      color: "Blue",
    }),
  ];

  await Effect.runPromise(
    Effect.gen(function* () {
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
        FROM jsonb_array_elements(${JSON.stringify(zeroMatchCatalog)}::jsonb) AS card`;
      yield* sql`CREATE INDEX exact_terms ON search.vehicle USING gin (search_tokens)`;
      yield* sql`CREATE INDEX words ON search.vehicle USING gin (words)`;
      yield* sql`ALTER TABLE search.vehicle ALTER COLUMN engine_specs SET DEFAULT '{}'`;
      yield* sql`ALTER TABLE search.vehicle ALTER COLUMN location_code SET DEFAULT 'example'`;
      yield* addPackedSearchCards;
      yield* indexGuestPhraseFields;
      yield* createYardPoints;
      yield* createVehicleMatch;
      yield* sql`CREATE TABLE search.default_count_receipt (singleton boolean PRIMARY KEY, valid boolean NOT NULL, groups jsonb)`;

      for (const [joined, spaced] of [
        ["500s", "500 s"],
        ["300c", "300 c"],
        ["300e", "300 e"],
      ] as const) {
        const resJoined = yield* searchDashboard(
          new URLSearchParams({ q: joined, yardTypes: "all" }),
          checkedSecond * 1000,
          { tier: "full", hiddenSources: [] },
        );

        const resSpaced = yield* searchDashboard(
          new URLSearchParams({ q: spaced, yardTypes: "all" }),
          checkedSecond * 1000,
          { tier: "full", hiddenSources: [] },
        );

        expect([joined, resJoined.nbHits, resJoined.hits]).toEqual([joined, 0, []]);
        expect([spaced, resSpaced.nbHits, resSpaced.hits]).toEqual([spaced, 0, []]);
      }

      // Confirm Postgres leads the actual vehicleSelection guardedTokenGroups branch with the
      // `exact_terms` GIN index (BitmapOr over `words` + `exact_terms`, zero Seq Scan).
      const selection = yield* vehicleSelection({
        terms: ["300", "c"],
        makes: [],
        models: [],
        yardNames: [],
        service: null,
        earliestArrival: null,
        minimumYear: null,
        maximumYear: null,
        page: 0,
        hitsPerPage: 24,
      });

      const planRows = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SET LOCAL enable_seqscan = off`;

          return yield* sql<{
            "QUERY PLAN": string;
          }>`EXPLAIN SELECT vin FROM search.vehicle ${selection.where}`;
        }),
      );

      const planText = planRows.map((row) => row["QUERY PLAN"]).join("\n");
      expect(planText).toContain("exact_terms");
      expect(planText).toContain("Bitmap Index Scan");
      expect(planText).not.toContain("Seq Scan");
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);
