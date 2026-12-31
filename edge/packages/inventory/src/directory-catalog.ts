import { Schema } from "effect";
import { CityDirectory } from "./city-directory.ts";
import { Slug } from "./slug.ts";
import { DormantYard } from "./dormant-yard.ts";
import { catalogVisibility } from "./source-visibility.ts";
import { VehicleName } from "./vehicle-name.ts";
import { YardBrand } from "./yard-brand.ts";
import { YardName } from "./yard-name.ts";
import { YardPath } from "./yard-path.ts";

const timestamp = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 }),
);

export const DirectoryMetadata = Schema.Struct({
  name: Schema.String,
  city: Schema.String,
  state: Schema.String,
  operator: Schema.NullOr(Schema.String),
});

export const DirectoryYard = Schema.Struct({
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  name: Schema.String,
  city: Schema.String,
  state: Schema.String,
  metadata: Schema.NullOr(DirectoryMetadata),
  inventoryUrl: Schema.NullOr(Schema.String),
  publishedAt: Schema.NullOr(timestamp),
  departedAt: Schema.NullOr(timestamp),
});

export const YardMakeCount = Schema.Struct({
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  make: Schema.String,
  count: Schema.Int.check(Schema.isGreaterThan(0)),
});

export const DirectoryCapture = Schema.Struct({
  capturedAt: timestamp,
  checkpoint: Schema.Int,
  yards: Schema.NonEmptyArray(DirectoryYard),
  counts: Schema.NonEmptyArray(YardMakeCount),
  publications: Schema.NonEmptyArray(
    Schema.Struct({ source: Schema.String, publishedAt: Schema.NullOr(timestamp) }),
  ),
  ownerHidden: Schema.Array(Schema.NonEmptyString),
});

export type DirectoryCapture = typeof DirectoryCapture.Type;

// Live publications can have no indexable makes or routed yards. The original
// capture schema still requires a nonempty production bootstrap.
type DirectoryInput = {
  readonly capturedAt: number;
  readonly ownerHidden: readonly string[];
  readonly publications: readonly DirectoryCapture["publications"][number][];
  readonly yards: readonly DirectoryCapture["yards"][number][];
  readonly counts: readonly DirectoryCapture["counts"][number][];
};

export const DirectoryEntry = Schema.Struct({
  path: Schema.String.check(
    Schema.isPattern(/^\/(?:chains|junkyards)\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/u),
  ),
  modified: Schema.NullOr(timestamp),
});

export type DirectoryEntry = typeof DirectoryEntry.Type;

function newest(dates: readonly (number | null)[]) {
  let latest: number | null = null;

  for (const at of dates) if (at !== null && (latest === null || at > latest)) latest = at;

  return latest;
}

export function resolveDirectoryYard<
  T extends Pick<
    typeof DirectoryYard.Type,
    "source" | "name" | "city" | "metadata" | "inventoryUrl"
  >,
>(yard: T) {
  const identity = { ...yard, ...yard.metadata, operator: yard.metadata?.operator ?? null };

  return { ...identity, name: YardName.resolve(identity) };
}

function routedYards(
  capture: DirectoryInput,
  isYardHidden: (source: string, code: string) => boolean,
) {
  const yards = capture.yards.map(resolveDirectoryYard);

  const permitted = yards.filter(
    (yard) =>
      yard.source !== "upullitne" &&
      yard.source !== "brandywine" &&
      !capture.ownerHidden.includes(yard.source),
  );

  const listed = permitted.filter(
    (yard) => !isYardHidden(yard.source, yard.code) && yard.departedAt === null,
  );

  const paths = YardPath.assign(listed);

  const active = listed.flatMap((yard) => {
    const path = paths.get(YardPath.key(yard));

    return path ? [{ ...yard, path }] : [];
  });

  const dormant = permitted.flatMap<(typeof permitted)[number] & { dormant: DormantYard }>(
    (yard) => {
      if (yard.departedAt !== null)
        return [
          {
            ...yard,
            dormant: { kind: "emptied" as const, since: new Date(yard.departedAt).toISOString() },
          },
        ];

      if (isYardHidden(yard.source, yard.code) && yard.publishedAt !== null)
        return [
          {
            ...yard,
            dormant: {
              kind: "unconfirmed" as const,
              since: new Date(yard.publishedAt).toISOString(),
            },
          },
        ];

      return [];
    },
  );

  return { active, dormant: DormantYard.pages(listed, dormant, capture.capturedAt) };
}

/**
 * Minimum live vehicles of one make at a yard before that yard-make page is
 * promoted in `/junkyards/sitemap-makes.xml`. Smaller yard-make pages remain
 * live for visitors without diluting crawl budget across thin permutations.
 */
const YARD_MAKE_SITEMAP_MIN_VEHICLES = 30;

function yardMakeEntries(
  rows: DirectoryInput["counts"],
  isYardHidden: (source: string, code: string) => boolean,
  active: ReturnType<typeof routedYards>["active"],
) {
  const yards = new Map(active.map((yard) => [YardPath.key(yard), yard]));
  const groups = new Map<string, { spellings: Map<string, number>; yards: Map<string, number> }>();

  for (const row of rows) {
    if (isYardHidden(row.source, row.code)) continue;
    const key = VehicleName.makeKey(row.make);

    if (!key) continue;

    const group = groups.get(key) ?? {
      spellings: new Map<string, number>(),
      yards: new Map<string, number>(),
    };

    group.spellings.set(row.make, (group.spellings.get(row.make) ?? 0) + row.count);
    const yard = YardPath.key(row);
    group.yards.set(yard, (group.yards.get(yard) ?? 0) + row.count);
    groups.set(key, group);
  }

  const ranked: { path: string; modified: number | null; count: number }[] = [];

  for (const { spellings, yards: counts } of groups.values()) {
    const slug = Slug.from(VehicleName.makeName(VehicleName.preferredSpelling(spellings)));

    if (!slug) continue;

    for (const [key, count] of counts) {
      const yard = yards.get(key);

      if (yard && count >= YARD_MAKE_SITEMAP_MIN_VEHICLES)
        ranked.push({
          path: YardPath.makeHref(yard.path, slug),
          modified: yard.publishedAt,
          count,
        });
    }
  }

  return ranked
    .toSorted((a, b) => b.count - a.count || a.path.localeCompare(b.path))
    .map(({ path, modified }): DirectoryEntry => ({ path, modified }));
}

export function projectDirectory(capture: DirectoryInput) {
  const liveConfirmations = capture.yards.flatMap((yard) =>
    yard.departedAt === null
      ? [{ source: yard.source, code: yard.code, confirmedAt: yard.publishedAt }]
      : [],
  );

  const { isYardHidden } = catalogVisibility(
    capture.capturedAt,
    capture.publications,
    capture.ownerHidden,
    liveConfirmations.length > 0 ? liveConfirmations : undefined,
  );

  const { active, dormant } = routedYards(capture, isYardHidden);
  const publications = new Map(capture.publications.map((row) => [row.source, row.publishedAt]));
  const yardTotals = new Map<string, number>();

  for (const row of capture.counts) {
    if (isYardHidden(row.source, row.code)) continue;
    const key = YardPath.key(row);
    yardTotals.set(key, (yardTotals.get(key) ?? 0) + row.count);
  }

  const prioritizedActive = active.toSorted(
    (a, b) =>
      (yardTotals.get(YardPath.key(b)) ?? 0) - (yardTotals.get(YardPath.key(a)) ?? 0) ||
      a.path.href.localeCompare(b.path.href),
  );

  const byRegion = YardPath.byRegion(active);

  const cityHubs = byRegion.flatMap(({ region, yards }) =>
    CityDirectory.group(region.slug, yards, (yard) => yardTotals.get(YardPath.key(yard)) ?? 0).map(
      (city) => ({
        path: city.href,
        modified: newest(city.yards.map((yard) => yard.publishedAt)),
      }),
    ),
  );

  return {
    legacyPypPaths: Object.fromEntries(
      active
        .filter((yard) => yard.source === "pyp" && /^\d+$/u.test(yard.code))
        .map((yard) => [yard.code, yard.path.href] as const),
    ),
    hubs: [
      ...byRegion.map(({ region, yards }) => ({
        path: YardPath.regionHref(region),
        modified: newest(yards.map((yard) => yard.publishedAt)),
      })),
      ...cityHubs,
      ...prioritizedActive.map((yard) => ({ path: yard.path.href, modified: yard.publishedAt })),
      ...dormant.map((yard) => ({
        path: yard.path.href,
        modified: Date.parse(yard.dormant.since),
      })),
    ],
    chains: YardBrand.chains(active).map((chain) => ({
      path: chain.href,
      modified:
        newest(chain.yards.map((yard) => publications.get(yard.source) ?? null)) ??
        newest(chain.yards.map((yard) => yard.publishedAt)),
    })),
    makes: yardMakeEntries(capture.counts, isYardHidden, active),
  };
}
