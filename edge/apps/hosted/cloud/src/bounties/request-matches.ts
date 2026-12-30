import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { readDecoded, type SnapshotReader } from "../yard-snapshots/stored-object.ts";
import { bountyVehicleSelection, type BountyVehicleTarget } from "./bounty-search.ts";
import {
  MatchedCar,
  RequestMatchFormat,
  type MatchedPlaces,
  type NewestCars,
} from "./match-format.ts";
import { readShippingYards } from "./shipping-yards.ts";

/** The most cars any page lists for one request. */
const LISTED = 3;

const RankedRows = Schema.Array(
  Schema.Struct({
    ...MatchedCar.fields,
    source: Schema.String,
    code: Schema.String,
    rank: Schema.Int,
    place_rank: Schema.Int,
    matches: Schema.Int,
  }),
);

/** Two requests for the same cars share one answer. */
export const targetKey = ({ yearMin, yearMax, make, model }: BountyVehicleTarget) =>
  JSON.stringify([yearMin, yearMax, make, model]);

/** Finished requests whose cars are still kept ready. Older ones ask the database when opened. */
const FINISHED_KEPT = 40;

/** The cars people are looking for, one entry for each distinct request. */
export const readRequestTargets = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        yearMin: Schema.Int,
        yearMax: Schema.Int,
        make: Schema.String,
        model: Schema.String,
        /** Whether anyone still wants the part. The yards that ship are only shown then. */
        active: Schema.Boolean,
      }),
    ),
  )(
    yield* sql`SELECT year_min AS "yearMin", year_max AS "yearMax", make, model, active FROM (
        SELECT year_min, year_max, make, model,
          bool_or(status IN ('open', 'claimed', 'pulled', 'shipped')) AS active,
          row_number() OVER (
            PARTITION BY bool_or(status IN ('open', 'claimed', 'pulled', 'shipped'))
            ORDER BY max(created_at) DESC, make, model, year_min, year_max
          ) AS nth
        FROM bounties.bounty GROUP BY year_min, year_max, make, model
      ) targets WHERE active OR nth <= ${FINISHED_KEPT}
      ORDER BY make, model, year_min, year_max`,
  );
});

export const readCarMatches = Effect.fnUntraced(function* (target: BountyVehicleTarget) {
  const sql = yield* SqlClient.SqlClient;
  const { where } = yield* bountyVehicleSelection(target);

  // Ranked without the card, which is large, and then read for the few cars that are kept.
  const rows = yield* Schema.decodeUnknownEffect(RankedRows)(
    yield* sql`WITH matched AS MATERIALIZED (
        SELECT vin, source, location_code, known, arrival_ts,
          (card #>> '{_geoloc,lat}')::float8 AS lat, (card #>> '{_geoloc,lng}')::float8 AS lng
        FROM search.vehicle ${where} AND (card->>'isMissing')::boolean IS NOT TRUE
      ),
      ranked AS (
        SELECT *, count(*) OVER ()::int AS matches,
          row_number() OVER (ORDER BY known DESC, arrival_ts DESC, vin)::int AS rank,
          row_number() OVER (PARTITION BY source, location_code, lat, lng
            ORDER BY arrival_ts DESC, vin)::int AS place_rank
        FROM matched
      )
      SELECT r.source, r.location_code AS code, r.lat, r.lng, r.arrival_ts::float8 AS arrival_ts,
        r.matches, r.rank, r.place_rank,
        coalesce(v.card->>'objectID', v.vin) AS id,
        nullif(v.card->>'vin', '') AS vin,
        v.year,
        v.make,
        coalesce(v.card->>'model', '') AS model,
        v.card->>'trim' AS trim,
        coalesce(v.card->>'locationName', '') AS location_name,
        coalesce(v.card->>'locationCity', '') AS location_city,
        coalesce(v.card->>'stateAbbr', '') AS state_abbr,
        v.card->>'row' AS row,
        v.card->>'section' AS section,
        v.card #>> '{arrivalDate,date}' AS arrival_date,
        v.card->>'imageUrl' AS image_url
      FROM ranked r JOIN search.vehicle v USING (vin)
      WHERE r.rank <= ${LISTED} OR r.place_rank <= ${LISTED}
      ORDER BY r.rank`,
  );

  const places = new Map<string, MatchedCar[]>();

  for (const { source, code, rank: _rank, place_rank, matches: _matches, ...car } of rows) {
    if (place_rank > LISTED) continue;
    const place = JSON.stringify([source, code, car.lat, car.lng]);
    places.set(place, [...(places.get(place) ?? []), car]);
  }

  return {
    count: rows[0]?.matches ?? 0,
    newest: rows.flatMap(({ source: _s, code: _c, rank, place_rank: _p, matches: _m, ...car }) =>
      rank <= LISTED ? [car] : [],
    ),
    places: [...places].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, cars]) => cars),
  };
});

/**
 * Nearest first, then newest. It compares degrees and not miles, as the board always has, so a
 * car a little further north can come before one further east.
 */
export function nearestCars(
  { places }: Pick<MatchedPlaces, "places">,
  from: { readonly lat: number; readonly lng: number },
): readonly MatchedCar[] {
  const away = ({ lat, lng }: MatchedCar) =>
    lat === null || lng === null
      ? Number.POSITIVE_INFINITY
      : (lat - from.lat) * (lat - from.lat) + (lng - from.lng) * (lng - from.lng);

  return places
    .flat()
    .map((car) => ({ car, away: away(car) }))
    .sort(
      (a, b) =>
        (a.away === b.away ? 0 : a.away - b.away) ||
        b.car.arrival_ts - a.car.arrival_ts ||
        (a.car.id < b.car.id ? -1 : 1),
    )
    .slice(0, LISTED)
    .map(({ car }) => car);
}

/** Where a page gets the cars that fit a request. */
export interface RequestMatches {
  readonly newest: (
    target: BountyVehicleTarget,
  ) => Effect.Effect<NewestCars, unknown, SqlClient.SqlClient>;
  readonly places: (
    target: BountyVehicleTarget,
  ) => Effect.Effect<MatchedPlaces, unknown, SqlClient.SqlClient>;
}

/** Asks the database. For a request the yard sync has not seen yet, and when storage fails. */
export const liveMatches: RequestMatches = {
  newest: (target) =>
    readCarMatches(target).pipe(Effect.map(({ count, newest }) => ({ count, newest }))),
  places: (target) =>
    Effect.all({
      places: readCarMatches(target).pipe(Effect.map(({ places }) => places)),
      shipping: readShippingYards(target),
    }),
};

/**
 * What the yard sync stored when a yard last published. Make one for each request: it keeps the
 * list it read, and requests must not share a read.
 */
export const storedMatches = Effect.fnUntraced(function* (reader: SnapshotReader) {
  const list = yield* Effect.cached(
    readDecoded(reader, RequestMatchFormat.key, RequestMatchFormat.decode).pipe(
      Effect.tapCause((cause) => Effect.logWarning("Stored request matches are unreadable", cause)),
      Effect.orElseSucceed(() => []),
    ),
  );

  const find = (target: BountyVehicleTarget) =>
    Effect.map(list, (stored) => stored.find((match) => match.target === targetKey(target)));

  const readPlaces = Effect.fnUntraced(function* (target: BountyVehicleTarget) {
    const stored = yield* find(target);

    if (stored === undefined) return yield* liveMatches.places(target);

    return yield* readDecoded(reader, stored.places, RequestMatchFormat.decodePlaces).pipe(
      Effect.catch(() => liveMatches.places(target)),
    );
  });

  const read = new Map<string, ReturnType<typeof readPlaces>>();

  const matches: RequestMatches = {
    newest: Effect.fnUntraced(function* (target) {
      return (yield* find(target)) ?? (yield* liveMatches.newest(target));
    }),
    places: Effect.fnUntraced(function* (target) {
      const key = targetKey(target);
      const places = read.get(key) ?? (yield* Effect.cached(readPlaces(target)));
      read.set(key, places);

      return yield* places;
    }),
  };

  return matches;
});
