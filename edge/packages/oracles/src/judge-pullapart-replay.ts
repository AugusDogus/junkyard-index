import { reusablePullapartEnrichment } from "@junkyard-index/crawlers/pullapart-cache";
import {
  PullapartCanonicalVehicle,
  pullapartVehicle,
} from "@junkyard-index/crawlers/pullapart-vehicle";
import { decodeMakes, decodeRows } from "@junkyard-index/crawlers/pullapart-wire";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { decodeLines, failReplay, openReplay } from "./pullapart-replay-files.ts";

const Golden = Schema.Struct({
  vin: Schema.NonEmptyString,
  base: PullapartCanonicalVehicle,
  cached: PullapartCanonicalVehicle,
  refreshCohort: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })),
});

const Yard = Schema.Struct({
  locationCode: Schema.NonEmptyString,
  locationCity: Schema.String,
  state: Schema.String,
  operator: Schema.Literals(["Pull-A-Part", "U-Pull-&-Pay"]),
  postalCode: Schema.String,
  lat: Schema.Number,
  lng: Schema.Number,
});

const SourceName = Schema.Struct({
  sourceMake: Schema.NonEmptyString,
  sourceModel: Schema.NonEmptyString,
});

const Names = Schema.Struct({
  vin: Schema.NonEmptyString,
  previous: SourceName,
  current: SourceName,
});

const observedPages = [
  {
    yard: 42,
    makes: 36,
    pages: [
      [16, 226],
      [24, 177],
    ],
  },
  {
    yard: 43,
    makes: 40,
    pages: [
      [16, 149],
      [24, 207],
      [27, 74],
      [56, 43],
    ],
  },
] as const;

function indexVins<T extends { vin: string }>(rows: readonly T[]) {
  const vins = new Map(rows.map((row) => [row.vin, row]));

  return vins.size === rows.length
    ? Effect.succeed(vins)
    : failReplay("An inventory or golden file contains duplicate VINs.");
}

const inventory = Effect.fnUntraced(function* (
  text: string,
  expected: {
    total: number;
    fresh: number;
    totalByYard: Readonly<Record<string, number>>;
    freshByYard: Readonly<Record<string, number>>;
  },
  total: number,
  fresh: number,
) {
  const rows = yield* decodeLines(text, PullapartCanonicalVehicle);
  const vins = yield* indexVins(rows);
  const yards = new Map<string, number>();

  for (const row of rows) yards.set(row.locationCode, (yards.get(row.locationCode) ?? 0) + 1);

  if (
    vins.size !== total ||
    rows.length !== total ||
    total !== expected.total ||
    fresh !== expected.fresh ||
    !isDeepStrictEqual(Object.fromEntries(yards), expected.totalByYard) ||
    yards.size !== 35 ||
    Object.keys(expected.freshByYard).length !== yards.size ||
    Object.entries(expected.freshByYard).some(
      ([yard, count]) => !yards.has(yard) || count > (yards.get(yard) ?? 0),
    ) ||
    Object.values(expected.freshByYard).reduce((sum, n) => sum + n, 0) !== fresh
  )
    return yield* failReplay("The published vehicle census differs from the frozen source export.");

  return vins;
});

const result = await Effect.runPromise(
  Effect.gen(function* () {
    const [directory, manifestDigest, goldenPath] = process.argv.slice(2);

    if (!directory || !manifestDigest || !goldenPath)
      return yield* failReplay(
        "Pass the allowlisted archive directory, independently recorded manifest SHA-256 and pinned legacy golden NDJSON.",
      );
    const { manifest, read } = yield* openReplay(directory, manifestDigest);
    const prior = yield* inventory(yield* read("previous.ndjson"), manifest.previous, 43972, 43012);
    const current = yield* inventory(yield* read("current.ndjson"), manifest.current, 43303, 42973);

    const overlap = yield* indexVins(
      yield* decodeLines(yield* read("overlap.ndjson"), PullapartCanonicalVehicle),
    );

    const names = yield* indexVins(yield* decodeLines(yield* read("source-names.ndjson"), Names));

    const yardRows = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Yard)))(
      yield* read("yards.json"),
    );

    const yards = new Map(yardRows.map((y) => [y.locationCode, y]));

    const legacyText = yield* Effect.tryPromise({
      try: () => Bun.file(goldenPath).text(),
      catch: () => failReplay("Could not read the independently generated legacy fixture."),
    });

    const legacySha256 = createHash("sha256").update(legacyText).digest("hex");

    if (legacySha256 !== "1571a04b0d14997e85408fa9e8f44ae3d9f461b12287eb4ca38f0930ce525233")
      return yield* failReplay("The golden output differs from the pinned historical oracle.");
    const golden = yield* indexVins(yield* decodeLines(legacyText, Golden));
    const seen = new Set<string>();
    let checks = 0;

    if (
      golden.size !== manifest.rawVins ||
      overlap.size !== golden.size ||
      names.size !== golden.size ||
      yards.size !== 35 ||
      yardRows.length !== yards.size
    )
      return yield* failReplay("Missing or extra vehicles or yards in the replay corpus.");

    for (const spec of observedPages) {
      const code = String(spec.yard);
      const yard = yards.get(code);

      if (!yard) return yield* failReplay("An archived search has no matching published yard.");
      const makes = yield* decodeMakes(yield* read("makes-" + code + ".json"));

      if (makes.length !== spec.makes)
        return yield* failReplay("Archived make catalog size differs.");

      for (const [make, count] of spec.pages) {
        if (!makes.some((m) => m.makeID === make))
          return yield* failReplay("The requested make is absent from the archived roster.");

        const rows = yield* decodeRows(
          yield* read("search-" + code + "-" + make + ".json"),
          spec.yard,
          make,
        );

        if (rows.length !== count)
          return yield* failReplay(
            "The candidate search page count differs from its captured response.",
          );

        for (const row of rows) {
          const previous = prior.get(row.vin);
          const saved = current.get(row.vin);
          const name = names.get(row.vin);
          const expected = golden.get(row.vin);

          if (
            !previous ||
            !saved ||
            !expected ||
            !name ||
            seen.has(row.vin) ||
            !isDeepStrictEqual(saved, overlap.get(row.vin))
          )
            return yield* failReplay(
              "A decoded VIN is duplicated or missing a corresponding oracle row.",
            );
          seen.add(row.vin);

          const location = {
            locationID: spec.yard,
            locationName: row.locName,
            cityName: yard.locationCity,
            stateName: yard.state,
            zipCode: yard.postalCode,
            siteTypeID: yard.operator === "U-Pull-&-Pay" ? 5 : 0,
            address1: "",
            address2: "",
            phone: "",
          };

          const geo = { lat: yard.lat, lng: yard.lng };
          const base = pullapartVehicle(row, location, geo, { detail: null, imageUrl: null });

          if (!base || !isDeepStrictEqual(base, expected.base))
            return yield* failReplay(
              "Candidate base transformation differs from the pinned legacy output.",
            );

          const publishedBase = {
            ...saved,
            make: name.current.sourceMake,
            model: name.current.sourceModel,
            color: null,
            engine: null,
            trim: null,
            transmission: null,
            imageUrl: null,
          };

          if (!isDeepStrictEqual(base, publishedBase))
            return yield* failReplay(
              "Candidate source fields differ from the independently published inventory.",
            );

          for (let day = 0; day < 7; day++) {
            const cached = reusablePullapartEnrichment(row, previous, day);

            if ((cached === null) !== (day === expected.refreshCohort))
              return yield* failReplay(
                "Candidate cache eligibility differs from the legacy weekly refresh cohort.",
              );

            if (
              cached &&
              !isDeepStrictEqual(pullapartVehicle(row, location, geo, { cached }), expected.cached)
            )
              return yield* failReplay(
                "Candidate cached enrichment differs from the pinned legacy result.",
              );
            checks++;
          }
        }
      }
    }

    if (seen.size !== manifest.rawVins)
      return yield* failReplay("Some archived vehicles were not replayed.");

    return {
      source: "pullapart",
      manifestSha256: manifestDigest,
      legacySha256,
      legacyRevision: "564e6ffc2515cf14820ade8c9c727e0bf88ec004",
      makesDocuments: 2,
      searchDocuments: 6,
      rawVehicles: seen.size,
      cacheDecisions: checks,
      unexplainedDifferences: 0,
      publishedInventory: {
        yards: yards.size,
        previous: prior.size,
        previousFresh: manifest.previous.fresh,
        current: current.size,
        currentFresh: manifest.current.fresh,
      },
      rawLocationDocuments: 0,
      rawEnrichmentDocuments: 0,
    };
  }),
);

console.log(JSON.stringify(result));
