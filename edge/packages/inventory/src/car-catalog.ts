import { Schema } from "effect";
import { Slug } from "./slug.ts";
import { VehicleName } from "./vehicle-name.ts";

export const CarCount = Schema.Struct({
  source: Schema.NonEmptyString,
  make: Schema.String,
  model: Schema.String,
  count: Schema.Int.check(Schema.isGreaterThan(0)),
});

type Spellings = Map<string, number>;

type MakeGroup = {
  spellings: Spellings;
  models: Map<string, Spellings>;
};

function add(spellings: Spellings, name: string, count: number) {
  spellings.set(name, (spellings.get(name) ?? 0) + count);
}

function indexable(key: string, spellings: Spellings) {
  return key !== "TTOYOTA" && [...spellings.values()].reduce((sum, count) => sum + count, 0) >= 20;
}

export function carSitemapPaths(
  rows: readonly (typeof CarCount.Type)[],
  hidden: ReadonlySet<string>,
) {
  const makes = new Map<string, MakeGroup>();

  for (const row of rows) {
    if (hidden.has(row.source)) continue;
    const key = VehicleName.makeKey(row.make);

    if (!key) continue;

    const group = makes.get(key) ?? {
      spellings: new Map<string, number>(),
      models: new Map<string, Spellings>(),
    };

    makes.set(key, group);
    add(group.spellings, row.make, row.count);
    const modelKey = VehicleName.modelKey(row.make, row.model);

    if (!modelKey) continue;
    const models = group.models.get(modelKey) ?? new Map<string, number>();
    add(models, VehicleName.baseModelName(row.make, row.model), row.count);
    group.models.set(modelKey, models);
  }

  const paths: string[] = [];

  for (const [key, group] of makes) {
    if (!indexable(key, group.spellings)) continue;
    const make = VehicleName.makeName(VehicleName.preferredSpelling(group.spellings));
    const href = "/cars/" + Slug.from(make);
    paths.push(href);

    for (const [modelKey, spellings] of group.models) {
      if (indexable(modelKey, spellings))
        paths.push(href + "/" + Slug.from(VehicleName.preferredSpelling(spellings)));
    }
  }

  return paths.sort();
}
