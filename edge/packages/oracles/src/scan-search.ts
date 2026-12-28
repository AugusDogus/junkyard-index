import { type SearchSpec, vehicleSelection } from "@junkyard-index/search";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const Membership = Schema.Struct({ n: Schema.Int, missing: Schema.Int, unexpected: Schema.Int });

export type SearchMembership = typeof Membership.Type;

const Result = Schema.Tuple([Membership]);

// Scan projected cards without using the lane indexes, tsvector, or count tables.
// This deliberately implements matching separately from the production query.
export function scanMembership(spec: SearchSpec) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const indexed = yield* vehicleSelection(spec, [], [], { allowTypo: true });

    const rows = yield* sql`
      WITH options AS (SELECT ${JSON.stringify(spec)}::jsonb AS s),
      terms AS MATERIALIZED (
        SELECT t, '^(' || string_agg(CASE WHEN i = 0 THEN t ELSE overlay(t placing '' from i for 1) END, '|') ||
          ')' || CASE WHEN pos = jsonb_array_length(s->'terms') THEN '' ELSE '$' END AS pattern
        FROM options, jsonb_array_elements_text(s->'terms') WITH ORDINALITY term(t,pos),
          generate_series(0, CASE WHEN length(t) >= 3 AND t !~ '^[0-9]+$' THEN length(t) ELSE 0 END) AS dropped(i)
        GROUP BY t, pos, s
      ), raw_matches AS (
      SELECT v.card->>'vin' AS vin FROM search.vehicle v CROSS JOIN options
      WHERE (s->>'service' IS NULL OR v.card->'yardTypes' ? (s->>'service'))
        AND NOT (coalesce(s->'excludedSources', '[]'::jsonb) ? (v.card->>'source'))
        AND (s->'radius' IS NULL OR 2 * 6371008.8 * asin(sqrt(least(1.0,
          sin(radians((v.card #>> '{_geoloc,lat}')::float8 - (s #>> '{radius,lat}')::float8)/2)^2 +
          cos(radians((s #>> '{radius,lat}')::float8))*cos(radians((v.card #>> '{_geoloc,lat}')::float8)) *
          sin(radians((v.card #>> '{_geoloc,lng}')::float8 - (s #>> '{radius,lng}')::float8)/2)^2)))
          <= (s #>> '{radius,meters}')::float8)
        AND ((s->>'earliestArrival') IS NULL OR (v.card->>'availableDateTs')::bigint >= (s->>'earliestArrival')::bigint)
        AND ((s->>'minimumYear') IS NULL OR (v.card->>'year')::int >= (s->>'minimumYear')::int)
        AND ((s->>'maximumYear') IS NULL OR (v.card->>'year')::int <= (s->>'maximumYear')::int)
        AND (jsonb_array_length(s->'makes') = 0 OR EXISTS (
          SELECT FROM jsonb_array_elements_text(s->'makes') m WHERE lower(m) = lower(v.card->>'make')))
        AND (jsonb_array_length(s->'models') = 0 OR EXISTS (
          SELECT FROM jsonb_array_elements_text(s->'models') m WHERE lower(m) = lower(v.card->>'model')))
        AND (jsonb_array_length(s->'yardNames') = 0 OR EXISTS (
          SELECT FROM jsonb_array_elements_text(s->'yardNames') y WHERE lower(y) = lower(v.card->>'locationName')))
        AND NOT EXISTS (
          SELECT FROM terms
          WHERE NOT (CASE WHEN length(t) >= 8 AND t ~ '[0-9]' THEN
            CASE WHEN length(t) >= 17 THEN upper(trim(v.card->>'vin')) = upper(t)
            ELSE starts_with(upper(trim(v.card->>'vin')), upper(t)) END
          ELSE EXISTS (SELECT FROM regexp_split_to_table(lower(concat_ws(' ', v.card->>'make', v.card->>'model',
            v.card->>'sourceModel', array_to_string(v.make_aliases,' '), v.card->>'year', v.card->>'color')),
            '[^[:alnum:]]+') w WHERE w ~ terms.pattern) END)
        )), indexed_matches AS (
          SELECT vin FROM search.vehicle ${indexed.where}
        )
        SELECT count(raw_matches.vin)::int AS n,
          (count(*) FILTER (WHERE indexed_matches.vin IS NULL))::int AS missing,
          (count(*) FILTER (WHERE raw_matches.vin IS NULL))::int AS unexpected
        FROM raw_matches FULL JOIN indexed_matches USING (vin)`;

    const [row] = yield* Schema.decodeUnknownEffect(Result)(rows);

    return row;
  });
}
