import { Schema } from "effect";
import { Slug } from "./slug.ts";
import { VehicleName } from "./vehicle-name.ts";
import { YardFreshness } from "./yard-freshness.ts";
import {
  DirectoryGroup,
  YardDirectoryCapture,
  positiveCount,
  yardDirectory,
} from "./yard-directory.ts";

export const MakeRollup = Schema.Tuple([
  Schema.NonEmptyString,
  Schema.NonEmptyString,
  Schema.String,
  Schema.String,
  positiveCount,
  Schema.Int,
  Schema.Int,
]);

const slug = DirectoryGroup.fields.slug;

const model = Schema.Struct({
  name: Schema.NonEmptyString,
  slug,
  title: Schema.NonEmptyString,
  count: positiveCount,
  minYear: Schema.Int,
  maxYear: Schema.Int,
  indexable: Schema.Boolean,
});

export const MakePages = Schema.NonEmptyArray(
  Schema.Struct({
    key: Schema.NonEmptyString,
    slug,
    name: Schema.NonEmptyString,
    count: positiveCount,
    indexable: Schema.Boolean,
    latest: DirectoryGroup.fields.latest,
    current: DirectoryGroup.fields.current,
    stale: DirectoryGroup.fields.stale,
    totalYards: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    models: Schema.Array(model),
    topYards: Schema.Array(
      Schema.Struct({
        href: Schema.String.check(
          Schema.isPattern(/^\/junkyards\/[a-z0-9-]+\/[a-z0-9-]+\/make\/[a-z0-9-]+$/u),
        ),
        name: Schema.String,
        place: Schema.String,
        count: positiveCount,
        checkedLabel: Schema.NullOr(Schema.String),
      }),
    ),
  }),
);

function add(counts: Map<string, number>, key: string, count: number) {
  counts.set(key, (counts.get(key) ?? 0) + count);
}

function byCount(a: { count: number; name: string }, b: { count: number; name: string }) {
  return b.count - a.count || a.name.localeCompare(b.name);
}

type Rollup = typeof MakeRollup.Type;

function groupRollups(rows: readonly Rollup[], identity: (row: Rollup) => string | null) {
  const groups = new Map<string, Rollup[]>();

  for (const row of rows) {
    const key = identity(row);

    if (!key) continue;
    const group = groups.get(key);

    if (group) group.push(row);
    else groups.set(key, [row]);
  }

  return groups;
}

function modelsFor(make: string, rows: readonly (typeof MakeRollup.Type)[]) {
  const models = [];

  for (const [key, group] of groupRollups(rows, (row) => VehicleName.modelKey(row[2], row[3]))) {
    const spellings = new Map<string, number>();
    const yards = new Map<string, { code: string; count: number }>();

    let count = 0,
      minYear = Infinity,
      maxYear = -Infinity;

    for (const [source, code, rawMake, rawModel, n, firstYear, lastYear] of group) {
      add(spellings, VehicleName.baseModelName(rawMake, rawModel), n);
      const id = source + ":" + code;
      yards.set(id, { code, count: (yards.get(id)?.count ?? 0) + n });
      count += n;
      minYear = Math.min(minYear, firstYear);
      maxYear = Math.max(maxYear, lastYear);
    }

    const name = VehicleName.preferredSpelling(spellings);
    const modelSlug = Slug.from(name);

    if (!modelSlug) continue;

    const ranked = [...yards].sort(
      ([, a], [, b]) => b.count - a.count || a.code.localeCompare(b.code),
    );

    models.push({
      name,
      slug: modelSlug,
      title: VehicleName.title(make, name),
      count,
      minYear,
      maxYear,
      indexable: key !== "TTOYOTA" && count >= 20,
      ranked,
    });
  }

  return models.sort(byCount);
}

function summarizeMake(group: readonly Rollup[]) {
  const spellings = new Map<string, number>();
  let count = 0;

  for (const row of group) {
    add(spellings, row[2], row[4]);
    count += row[4];
  }

  const name = VehicleName.makeName(VehicleName.preferredSpelling(spellings));
  const makeSlug = Slug.from(name);

  return { name, slug: makeSlug, count };
}

export function makePages(
  capture: typeof YardDirectoryCapture.Type,
  rows: readonly (typeof MakeRollup.Type)[],
  hiddenYardKeys?: ReadonlySet<string>,
) {
  const directory = yardDirectory(capture);
  const roster = new Map(directory.routed.map((yard) => [yard.source + ":" + yard.code, yard]));

  const shown = rows.filter(
    ([source, code]) =>
      !directory.isYardHidden(source, code) &&
      !hiddenYardKeys?.has(YardFreshness.yardKey(source, code)) &&
      source !== "upullitne" &&
      source !== "brandywine",
  );

  const pages = [];

  for (const [key, group] of groupRollups(shown, (row) => VehicleName.makeKey(row[2]))) {
    const { name, slug: makeSlug, count } = summarizeMake(group);

    if (!makeSlug) continue;
    const entries = modelsFor(name, group);
    const yardCounts = new Map<string, number>();

    for (const entry of entries)
      for (const [id, yard] of entry.ranked) add(yardCounts, id, yard.count);

    const yards = [...yardCounts]
      .sort(([, a], [, b]) => b - a)
      .flatMap(([id, n]) => {
        const yard = roster.get(id);

        return yard ? [{ ...yard, count: n }] : [];
      });

    const published = directory.publishGroup(yards);
    pages.push({
      key,
      slug: makeSlug,
      name,
      count,
      indexable: key !== "TTOYOTA" && count >= 20,
      latest: published.latest,
      current: published.current,
      stale: published.stale,
      totalYards: yards.length,
      models: entries.map(({ ranked: _ranked, ...row }) => row),
      topYards: published.yards.slice(0, 12).map((yard) => ({
        href: yard.href + "/make/" + makeSlug,
        name: yard.name,
        place: yard.city + ", " + yard.state,
        count: yard.count,
        checkedLabel: yard.checkedLabel,
      })),
    });
  }

  return pages.sort(byCount);
}

export function boardFromMakePages(pages: typeof MakePages.Type) {
  return pages
    .filter((page) => page.count > 1)
    .map((page) => ({
      name: page.name,
      href: "/cars/" + page.slug,
      count: page.count,
      common: page.indexable,
    }));
}

const makePath = Schema.String.check(Schema.isPattern(/^\/cars\/[a-z0-9-]+$/u));

export const MakeHistory = Schema.Tuple([
  makePath,
  Schema.String.check(Schema.isPattern(/^(?:|\/cars(?:\/[a-z0-9-]+)?)$/u)),
]);

export const MakeCapture = Schema.Struct({
  rollups: Schema.NonEmptyArray(MakeRollup),
  history: Schema.Array(MakeHistory),
});

export function capturedMakePaths(capture: typeof MakeCapture.Type) {
  const paths = new Set(capture.history.map(([path]) => path));

  for (const rows of groupRollups(capture.rollups, (row) => VehicleName.makeKey(row[2])).values()) {
    const { slug } = summarizeMake(rows);

    if (slug) paths.add("/cars/" + slug);
  }

  return paths;
}
