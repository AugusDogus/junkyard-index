import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

type YardId = { readonly source: string; readonly code: string };

/** Make and model as the yard spells them, and how many live cars. */
const YardCounts = Schema.Array(Schema.Tuple([Schema.String, Schema.String, Schema.Int]));

type YardCounts = typeof YardCounts.Type;

const Counted = Schema.Struct({
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  cars: YardCounts,
});

/** With the yard's marker when it was counted, or null for a yard without a page, which has none. */
const StoredCounts = Schema.Array(
  Schema.Struct({ ...Counted.fields, marker: Schema.NullOr(Schema.String) }),
);

const byBytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function countCars(rows: readonly { readonly make: string; readonly model: string }[]): YardCounts {
  const makes = new Map<string, Map<string, number>>();

  for (const { make, model } of rows) {
    const models = makes.get(make) ?? new Map<string, number>();
    models.set(model, (models.get(model) ?? 0) + 1);
    makes.set(make, models);
  }

  return [...makes].flatMap(([make, models]) =>
    [...models].map(([model, count]) => [make, model, count] as const),
  );
}

const readYardCounts = Effect.fnUntraced(function* (yards: readonly YardId[]) {
  if (yards.length === 0) return [];
  const sql = yield* SqlClient.SqlClient;

  return yield* Schema.decodeUnknownEffect(Schema.Array(Counted))(
    yield* sql`SELECT source, code, jsonb_agg(jsonb_build_array(make, model, n)) AS cars FROM (
        SELECT v.source, v.location_code AS code, v.make, v.model, count(*)::int AS n
        FROM jsonb_to_recordset(${JSON.stringify(yards)}::jsonb) y(source text, code text)
        JOIN inventory.vehicle v ON (v.source, v.location_code) = (y.source, y.code)
        WHERE v.missing_since_at IS NULL GROUP BY 1, 2, 3, 4
      ) counted GROUP BY source, code`,
  );
});

/** In the order that has always decided ties between two equally common spellings. */
function carCounts(yards: readonly (typeof Counted.Type)[]) {
  const ordered = yards
    .map((yard) => ({
      ...yard,
      cars: yard.cars.toSorted((a, b) => byBytes(a[0], b[0]) || byBytes(a[1], b[1])),
    }))
    .sort((a, b) => byBytes(a.source, b.source) || byBytes(a.code, b.code));

  return {
    models: () =>
      ordered.flatMap(({ source, code, cars }) =>
        cars.map(([make, model, count]) => ({ source, locationCode: code, make, model, count })),
      ),
    makes: () =>
      ordered.flatMap(({ source, code, cars }) => {
        const makes = new Map<string, number>();

        for (const [make, , count] of cars) makes.set(make, (makes.get(make) ?? 0) + count);

        return [...makes].map(([make, count]) => ({ source, code, make, count }));
      }),
  };
}

export type CarCounts = ReturnType<typeof carCounts>;

export const CarCounts = {
  count: countCars,
  of: carCounts,
  read: readYardCounts,
  decode: Schema.decodeUnknownEffect(Schema.fromJsonString(StoredCounts)),
} as const;
