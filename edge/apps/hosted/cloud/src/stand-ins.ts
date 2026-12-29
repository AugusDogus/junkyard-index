import { PublishedVehicle } from "@junkyard-index/inventory/published-vehicle";
import { BodyType, type BodyFacts } from "@junkyard-index/inventory/search-card";
import { drawingFor } from "@junkyard-index/marketing/stand-in/drawing-index";
import { type NeededDrawing, writeNeeded } from "@junkyard-index/marketing/stand-in/page-art";
import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { BodyClassCache } from "./yard/read-cache.ts";

const BodyClassRows = Schema.Array(
  Schema.Struct({ pattern: Schema.String, bodyClass: Schema.NullOr(Schema.String) }),
);

type Car = Omit<BodyFacts, "bodyClass"> & { readonly id?: string; readonly objectID?: string };

const carKey = (car: Car) => car.objectID ?? car.id ?? car.vin;

/**
 * The shape of each car, by vehicle key (`objectID` when present, else `vin`). Reads one
 * primary-key row per uncached VIN pattern, so call it with the cars being shown, not with a whole yard.
 */
export const readBodyTypes = Effect.fnUntraced(function* (
  cars: readonly Car[],
  options?: { readonly cache?: BodyClassCache; readonly now?: number },
) {
  const patterns = new Map<string, string>();

  for (const car of cars) {
    const pattern = PublishedVehicle.pattern(car.vin, car.year);

    if (pattern !== null) patterns.set(carKey(car), pattern);
  }

  const classes = new Map<string, string | null>();
  const uniquePatterns = [...new Set(patterns.values())];
  const cache = options?.cache;
  const now = cache ? (options?.now ?? (yield* Clock.currentTimeMillis)) : 0;
  const missingPatterns: string[] = [];

  for (const pattern of uniquePatterns) {
    const cached = cache?.get(pattern, now);

    if (cached !== undefined) {
      classes.set(pattern, cached);
    } else {
      missingPatterns.push(pattern);
    }
  }

  if (missingPatterns.length > 0) {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* Schema.decodeUnknownEffect(BodyClassRows)(
      yield* sql`SELECT c.pattern, c.data->>'bodyClass' AS "bodyClass"
        FROM jsonb_array_elements_text(${JSON.stringify(missingPatterns)}::jsonb) k(pattern)
        JOIN inventory.vin_decode_cache c ON c.pattern = k.pattern`,
    );

    for (const row of rows) classes.set(row.pattern, row.bodyClass);

    if (cache) {
      for (const pattern of missingPatterns) {
        cache.set(pattern, classes.get(pattern) ?? null, now);
      }
    }
  }

  return new Map(
    cars.map((car) => {
      const key = carKey(car);

      return [key, BodyType.resolve({ ...car, bodyClass: classes.get(patterns.get(key) ?? "") })];
    }),
  );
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
