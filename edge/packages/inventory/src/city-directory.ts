import { Slug } from "./slug.ts";

type CityYard = {
  readonly city: string;
  readonly state: string;
};

export type CityGroup<Yard extends CityYard> = {
  readonly name: string;
  readonly slug: string;
  readonly state: string;
  readonly href: string;
  readonly vehicles: number;
  readonly yards: readonly Yard[];
};

function href(regionSlug: string, citySlug: string): string {
  return `/junkyards/${regionSlug}/city/${citySlug}`;
}

function preferredName(spellings: ReadonlyMap<string, number>, fallback: string): string {
  return (
    [...spellings.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ??
    fallback
  );
}

/**
 * Groups yards within one state or province into multi-yard city hubs.
 * Single-yard towns are omitted so city pages never duplicate or cannibalize
 * a lone yard's own canonical page.
 */
function group<Yard extends CityYard>(
  regionSlug: string,
  yards: readonly Yard[],
  countOf: (yard: Yard) => number = () => 0,
): CityGroup<Yard>[] {
  type Bucket = {
    slug: string;
    state: string;
    spellings: Map<string, number>;
    vehicles: number;
    yards: Yard[];
  };

  const buckets = new Map<string, Bucket>();

  for (const yard of yards) {
    const city = yard.city.trim();
    const slug = Slug.from(city);

    if (!city || !slug) continue;

    const bucket: Bucket = buckets.get(slug) ?? {
      slug,
      state: yard.state.trim(),
      spellings: new Map(),
      vehicles: 0,
      yards: [],
    };

    bucket.yards.push(yard);
    bucket.vehicles += countOf(yard);
    bucket.spellings.set(city, (bucket.spellings.get(city) ?? 0) + 1);
    buckets.set(slug, bucket);
  }

  return [...buckets.values()]
    .flatMap((bucket) => {
      if (bucket.yards.length < 2) return [];
      const name = preferredName(bucket.spellings, bucket.slug);

      return [
        {
          name,
          slug: bucket.slug,
          state: bucket.state,
          href: href(regionSlug, bucket.slug),
          vehicles: bucket.vehicles,
          yards: bucket.yards,
        },
      ];
    })
    .sort(
      (a, b) =>
        b.vehicles - a.vehicles || b.yards.length - a.yards.length || a.name.localeCompare(b.name),
    );
}

export const CityDirectory = { href, group } as const;
