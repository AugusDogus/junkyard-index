import { PublishedVehicle } from "@junkyard-index/inventory/published-vehicle";
import { BodyType, type BodyFacts } from "@junkyard-index/inventory/search-card";
import { drawingFor } from "@junkyard-index/marketing/stand-in/drawing-index";
import { type NeededDrawing, writeNeeded } from "@junkyard-index/marketing/stand-in/page-art";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const BodyClassRows = Schema.Array(
  Schema.Struct({ pattern: Schema.String, bodyClass: Schema.NullOr(Schema.String) }),
);

type Car = Omit<BodyFacts, "bodyClass"> & { readonly id?: string; readonly objectID?: string };

const carKey = (car: Car) => car.objectID ?? car.id ?? car.vin;

/** NHTSA's body class for each VIN pattern that has one. Reads one primary-key row per pattern. */
export const readBodyClasses = Effect.fnUntraced(function* (patterns: ReadonlySet<string>) {
  if (patterns.size === 0) return new Map<string, string | null>();

  const sql = yield* SqlClient.SqlClient;

  const rows = yield* Schema.decodeUnknownEffect(BodyClassRows)(
    yield* sql`SELECT c.pattern, c.data->>'bodyClass' AS "bodyClass"
      FROM jsonb_array_elements_text(${JSON.stringify([...patterns])}::jsonb) k(pattern)
      JOIN inventory.vin_decode_cache c ON c.pattern = k.pattern`,
  );

  return new Map(rows.map((row) => [row.pattern, row.bodyClass]));
});

/** The shape of each car, by vehicle key (`objectID` when present, else `vin`). */
export const bodyTypesOf = <C extends Car>(
  cars: readonly C[],
  bodyClassOf: (car: C) => string | null | undefined,
) =>
  new Map(
    cars.map((car) => [carKey(car), BodyType.resolve({ ...car, bodyClass: bodyClassOf(car) })]),
  );

/** `bodyTypesOf` for cars whose body classes are not at hand. Call it with the cars being shown. */
export const readBodyTypes = Effect.fnUntraced(function* (cars: readonly Car[]) {
  const patternOf = (car: Car) => PublishedVehicle.pattern(car.vin, car.year);
  const classes = yield* readBodyClasses(new Set(cars.flatMap((car) => patternOf(car) ?? [])));

  return bodyTypesOf(cars, (car) => classes.get(patternOf(car) ?? ""));
});

const Hit = Schema.Struct({
  objectID: Schema.optionalKey(Schema.String),
  vin: Schema.String,
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  imageUrl: Schema.NullOr(Schema.String),
});

const isHit = Schema.is(Hit);

/**
 * Names the drawing for every card on a search page, and lists those the page needs: the ones of
 * cars without a photo. A card whose photo fails in the browser loads its own drawing then.
 */
export const withStandIns = Effect.fnUntraced(function* <
  Page extends { readonly hits: readonly Schema.JsonObject[] },
>(page: Page) {
  const bodies = yield* readBodyTypes(page.hits.filter(isHit));
  const needed: NeededDrawing[] = [];
  const hits: Schema.JsonObject[] = [];

  for (const hit of page.hits) {
    if (!isHit(hit)) {
      hits.push(hit);
      continue;
    }

    const bodyType = bodies.get(carKey(hit)) ?? null;
    const drawing = drawingFor({ ...hit, body: bodyType });

    if (!hit.imageUrl?.trim()) needed.push({ drawing, body: bodyType });
    hits.push({ ...hit, bodyType, drawing });
  }

  return { page: { ...page, hits }, needed: writeNeeded(needed) };
});
