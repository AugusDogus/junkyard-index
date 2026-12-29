import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { IngestionSource } from "@junkyard-index/inventory/source";
import type { HiddenYardRef } from "@junkyard-index/inventory/yard-freshness";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const labels = Schema.Array(Schema.NonEmptyString);

const YardValues = Schema.Struct({
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  makes: Schema.Array(Schema.String),
  colors: Schema.Array(Schema.String),
  states: Schema.Array(Schema.String),
});

const SearchedYard = Schema.Struct({
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  cars: Schema.Natural,
});

/**
 * With the yard's marker when it was read, or null for a yard without a page, which has none. The
 * marker says nothing of missing cars, and another source's crawl can take one over, so the number
 * of cars in search is kept too.
 */
const StoredValues = Schema.Array(
  Schema.Struct({
    ...YardValues.fields,
    cars: SearchedYard.fields.cars,
    marker: Schema.NullOr(Schema.String),
  }),
);

/** What the paid filters offer, for the sources and yards buyers can see. */
export const FilterLists = Schema.Struct({
  makes: labels,
  colors: labels,
  states: labels,
  yards: labels,
  sources: Schema.Array(IngestionSource),
});

type YardId = { readonly source: string; readonly code: string };

/** Every yard with cars in search, and how many, missing ones included. A yard without a page can have some. */
const readSearchedYards = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* Schema.decodeUnknownEffect(Schema.Array(SearchedYard))(
    yield* sql`SELECT source, location_code AS code, sum(vehicles)::int AS cars
      FROM search.yard_point WHERE vehicles > 0 GROUP BY 1, 2`,
  );
});

/** Search keeps a missing car until the inventory deletes it, so its make and color count. */
const readYardValues = Effect.fnUntraced(function* (yards: readonly YardId[]) {
  if (yards.length === 0) return [];
  const sql = yield* SqlClient.SqlClient;

  const found = yield* Schema.decodeUnknownEffect(Schema.Array(YardValues))(
    yield* sql`SELECT v.source, v.location_code AS code,
        jsonb_agg(DISTINCT v.make) AS makes,
        coalesce(jsonb_agg(DISTINCT v.color) FILTER (WHERE v.color <> ''), '[]') AS colors,
        coalesce(jsonb_agg(DISTINCT v.state)
          FILTER (WHERE v.missing_since_at IS NULL AND v.state <> ''), '[]') AS states
      FROM jsonb_to_recordset(${JSON.stringify(yards)}::jsonb) y(source text, code text)
      JOIN inventory.vehicle v ON (v.source, v.location_code) = (y.source, y.code) GROUP BY 1, 2`,
  );

  // As the search index names them.
  return found.map((yard) => ({
    ...yard,
    makes: [...new Set(yard.makes.map(normalizeCanonicalMake))],
  }));
});

const sorted = (values: Iterable<string>) =>
  [...new Set(values)].filter((value) => value !== "").sort();

function filterLists(
  values: readonly (typeof YardValues.Type)[],
  pages: readonly (YardId & { readonly name: string })[],
  hidden: {
    readonly hiddenSources: readonly IngestionSource[];
    readonly hiddenYards: readonly HiddenYardRef[];
  },
): typeof FilterLists.Type {
  // Omit retired, temporarily hidden, and not-yet-activated sources from paid filter options.
  const unlisted = new Set<string>([
    ...hidden.hiddenSources,
    "upullitne",
    "brandywine",
    "thoroldauto",
  ]);

  const yardKey = ({ source, code }: YardId) => JSON.stringify([source, code]);
  const hiddenYards = new Set(hidden.hiddenYards.map(yardKey));
  const isVisible = (yard: YardId) => !unlisted.has(yard.source) && !hiddenYards.has(yardKey(yard));
  const seen = values.filter(isVisible);

  return {
    makes: sorted(seen.flatMap((yard) => yard.makes)),
    colors: sorted(seen.flatMap((yard) => yard.colors)),
    states: sorted(seen.flatMap((yard) => yard.states)),
    yards: sorted(pages.flatMap((yard) => (isVisible(yard) ? [yard.name] : []))),
    sources: IngestionSource.literals.filter((source) => !unlisted.has(source)),
  };
}

export const FilterValues = {
  readYards: readSearchedYards,
  read: readYardValues,
  lists: filterLists,
  decode: Schema.decodeUnknownEffect(Schema.fromJsonString(StoredValues)),
} as const;
