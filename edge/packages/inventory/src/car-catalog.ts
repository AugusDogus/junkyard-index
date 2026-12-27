import { Schema } from "effect";
import { Slug } from "./slug.ts";
import { VehicleName } from "./vehicle-name.ts";
import { YardFreshness } from "./yard-freshness.ts";

export const CarCount = Schema.Struct({
  source: Schema.NonEmptyString,
  locationCode: Schema.optionalKey(Schema.NonEmptyString),
  make: Schema.String,
  model: Schema.String,
  count: Schema.Int.check(Schema.isGreaterThan(0)),
});

export const MakeBoard = Schema.Array(
  Schema.Struct({
    name: Schema.NonEmptyString,
    href: Schema.String.check(Schema.isPattern(/^\/cars\/[a-z0-9]+(?:-[a-z0-9]+)*$/u)),
    count: Schema.Int.check(Schema.isGreaterThan(1)),
    common: Schema.Boolean,
  }),
);

type Spellings = Map<string, number>;

type MakeGroup = {
  spellings: Spellings;
  models: Map<string, Spellings>;
};

function add(spellings: Spellings, name: string, count: number) {
  spellings.set(name, (spellings.get(name) ?? 0) + count);
}

function total(spellings: Spellings) {
  return [...spellings.values()].reduce((sum, count) => sum + count, 0);
}

function indexable(key: string, count: number) {
  return key !== "TTOYOTA" && count >= 20;
}

function groupCatalog(
  rows: readonly (typeof CarCount.Type)[],
  hidden: ReadonlySet<string>,
  hiddenYardKeys?: ReadonlySet<string>,
) {
  const makes = new Map<string, MakeGroup>();

  for (const row of rows) {
    if (
      hidden.has(row.source) ||
      (row.locationCode !== undefined &&
        hiddenYardKeys?.has(YardFreshness.yardKey(row.source, row.locationCode)))
    )
      continue;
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

  return makes;
}

function namedTaxon(name: string, spellings: Spellings) {
  return { name, slug: Slug.from(name), count: total(spellings) };
}

function byCount(a: { name: string; count: number }, b: { name: string; count: number }) {
  return b.count - a.count || a.name.localeCompare(b.name);
}

export function yardTaxonomy(
  rows: readonly (typeof CarCount.Type)[],
  hidden: ReadonlySet<string>,
  hiddenYardKeys?: ReadonlySet<string>,
) {
  const result = [];

  for (const [key, group] of groupCatalog(rows, hidden, hiddenYardKeys)) {
    const make = namedTaxon(
      VehicleName.makeName(VehicleName.preferredSpelling(group.spellings)),
      group.spellings,
    );

    if (!make.slug) continue;
    const models = [];

    for (const spellings of group.models.values()) {
      const model = namedTaxon(VehicleName.preferredSpelling(spellings), spellings);

      if (model.slug) models.push(model);
    }

    result.push({ ...make, key, models: models.sort(byCount) });
  }

  return result.sort(byCount);
}

export function makeBoard(rows: readonly (typeof CarCount.Type)[], hidden: ReadonlySet<string>) {
  return [...groupCatalog(rows, hidden)]
    .flatMap(([key, group]) => {
      const count = total(group.spellings);
      const name = VehicleName.makeName(VehicleName.preferredSpelling(group.spellings));
      const slug = Slug.from(name);

      return count > 1 && slug
        ? [{ name, href: "/cars/" + slug, count, common: indexable(key, count) }]
        : [];
    })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export function carSitemapPaths(
  rows: readonly (typeof CarCount.Type)[],
  hidden: ReadonlySet<string>,
  hiddenYardKeys?: ReadonlySet<string>,
) {
  const makes = groupCatalog(rows, hidden, hiddenYardKeys);
  const makeEntries: { path: string; count: number }[] = [];
  const modelEntries: { path: string; count: number }[] = [];
  const seen = new Set<string>();

  for (const [key, group] of makes) {
    const makeCount = total(group.spellings);

    if (!indexable(key, makeCount)) continue;
    const make = VehicleName.makeName(VehicleName.preferredSpelling(group.spellings));
    const makeSlug = Slug.from(make);

    if (!makeSlug) continue;
    const href = "/cars/" + makeSlug;

    if (!seen.has(href)) {
      seen.add(href);
      makeEntries.push({ path: href, count: makeCount });
    }

    for (const [modelKey, spellings] of group.models) {
      const modelCount = total(spellings);

      if (!indexable(modelKey, modelCount)) continue;
      const modelSlug = Slug.from(VehicleName.preferredSpelling(spellings));

      if (!modelSlug) continue;
      const modelHref = href + "/" + modelSlug;

      if (!seen.has(modelHref)) {
        seen.add(modelHref);
        modelEntries.push({ path: modelHref, count: modelCount });
      }
    }
  }

  const byInventory = (a: { path: string; count: number }, b: { path: string; count: number }) =>
    b.count - a.count || a.path.localeCompare(b.path);

  return [
    ...makeEntries.toSorted(byInventory).map((entry) => entry.path),
    ...modelEntries.toSorted(byInventory).map((entry) => entry.path),
  ];
}
