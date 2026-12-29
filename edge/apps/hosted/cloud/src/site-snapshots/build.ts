import { ChainPages, chainPages } from "@junkyard-index/inventory/chain-directory";
import { landingArrivals, landingYards } from "@junkyard-index/inventory/landing-page";
import { boardFromMakePages, MakePages, makePages } from "@junkyard-index/inventory/make-pages";
import { makeRoutes } from "@junkyard-index/inventory/make-route";
import {
  modelDetail,
  type ModelYardContext,
  vehicleModelKey,
} from "@junkyard-index/inventory/model-detail";
import { modelRoutesFromRetired } from "@junkyard-index/inventory/model-route";
import {
  arrivedThisWeek,
  type ArrivalGroup,
  RegionPages,
  regionPages,
} from "@junkyard-index/inventory/region-directory";
import { catalogVisibility } from "@junkyard-index/inventory/source-visibility";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { yardDirectory, YardDirectoryCapture } from "@junkyard-index/inventory/yard-directory";
import { STALE_LABEL_AFTER_MS, YardFreshness } from "@junkyard-index/inventory/yard-freshness";
import { topIndexableModels } from "@junkyard-index/marketing/make-catalog";
import { Effect, Schema } from "effect";
import { bodyTypesOf } from "../stand-ins.ts";
import type { SnapshotIndex } from "../yard-snapshots/format.ts";
import type { SnapshotReader } from "../yard-snapshots/reader.ts";
import type { SiteDirectory } from "../yard-snapshots/site-directory.ts";
import { carTotals } from "./cars.ts";
import { type CarShard, type SiteObjects, SiteSnapshotFormat } from "./format.ts";
import { eachYardCars } from "./yard-cars.ts";

class SiteBuildFailed extends Schema.TaggedError<SiteBuildFailed>()("SiteBuildFailed", {
  message: Schema.String,
}) {}

type MakePage = (typeof MakePages.Type)[number];

type ModelEntry = { readonly make: MakePage; readonly entry: MakePage["models"][number] };

const yardKey = (yard: { readonly source: string; readonly code: string }) =>
  JSON.stringify([yard.source, yard.code]);

/** The yards the public site lists at `now`, by the same rule search and yard pages use. */
function visibleYards(directory: SiteDirectory, now: number) {
  const visibility = catalogVisibility(
    now,
    directory.publications,
    directory.ownerHidden,
    directory.yards.length > 0 ? directory.yards : undefined,
  );

  return {
    hiddenYardKeys: visibility.hiddenYardKeys,
    yards: directory.yards.filter(
      ({ source, code }) =>
        !visibility.isYardHidden(source, code) && source !== "upullitne" && source !== "brandywine",
    ),
  };
}

type RoutedYard = ReturnType<typeof yardDirectory>["routed"][number];

/** Each yard as model pages name it, and the last moment one of their labels changed. */
function modelYards(routed: readonly RoutedYard[], directory: SiteDirectory, now: number) {
  const dates = new Map<string, number | null>(
    directory.publications.map((p) => [p.source, p.publishedAt]),
  );

  const confirmed = new Map(directory.yards.map((yard) => [yardKey(yard), yard.confirmedAt]));
  const contexts = new Map<string, typeof ModelYardContext.Type>();

  let carsAt = Math.max(
    directory.retired.capturedAt,
    directory.baselineAt,
    directory.acceptedAt ?? 0,
  );

  for (const { source, code, headline, city, state, path, check } of routed) {
    const checkedAt =
      check !== null
        ? check.at
        : (confirmed.get(yardKey({ source, code })) ?? dates.get(source) ?? null);

    const { name, country } = path.region;

    contexts.set(YardFreshness.yardKey(source, code), {
      yard: {
        source,
        code,
        headline,
        city,
        state,
        path: { href: path.href, region: { name, country } },
      },
      checkedAt,
      checkUnknown: check?.at === null,
    });

    // A page changes once more when a yard crosses the stale label's age.
    if (checkedAt !== null && YardFreshness.isStaleLabel(checkedAt, now))
      carsAt = Math.max(carsAt, checkedAt + STALE_LABEL_AFTER_MS);
  }

  return { contexts, dates, carsAt };
}

/**
 * Builds every site-wide page's data from one yard index. It holds one yard's cars at a time and
 * keeps only what the pages show.
 */
export const buildSite = Effect.fnUntraced(function* (
  reader: SnapshotReader,
  index: SnapshotIndex,
  directory: SiteDirectory,
  now: number,
) {
  const visible = visibleYards(directory, now);
  const { makes: formerMakes, models: formerModels } = directory.retired;

  if (formerMakes === null)
    return yield* new SiteBuildFailed({
      message:
        "The list of former make pages is missing, so their redirects would break. The site keeps its last version. Restore make_catalog.history in inventory.car_sitemap.",
    });

  const totals = carTotals();
  const weekly: (typeof ArrivalGroup.Type)[] = [];

  const { yards, fellBack, leftOut } = yield* eachYardCars(
    reader,
    index,
    visible.yards,
    (yard, cars) =>
      Effect.gen(function* () {
        const counted = totals.startYard(yard);
        let count = 0;

        yield* cars.each((row, index) => {
          const { available_date: available, observed_arrival_at: observed } = row;
          counted.add(row, index);

          if (arrivedThisWeek({ available, observed }, now)) count += 1;
        });

        counted.finish(cars);

        if (count > 0)
          weekly.push({
            source: yard.source,
            locationCode: yard.code,
            state: yard.state,
            available: null,
            observed: now,
            count,
          });
      }),
  );

  const capture = yield* Schema.decodeUnknownEffect(YardDirectoryCapture)({
    capturedAt: now,
    publications: directory.publications,
    ownerHidden: directory.ownerHidden,
    yards,
  });

  const regions = yield* Schema.decodeUnknownEffect(RegionPages)(
    regionPages({ ...capture, arrivals: weekly }, visible.hiddenYardKeys),
  );

  const chains = yield* Schema.decodeUnknownEffect(ChainPages)(chainPages(capture));

  const makes = yield* Schema.decodeUnknownEffect(MakePages)(
    makePages(capture, totals.rollups(), visible.hiddenYardKeys),
  );

  const { contexts, dates, carsAt } = modelYards(yardDirectory(capture).routed, directory, now);

  const makesIn = Array.from({ length: SiteSnapshotFormat.shards }, (): MakePage[] => []);
  const modelsIn = Array.from({ length: SiteSnapshotFormat.shards }, (): ModelEntry[] => []);

  for (const make of makes) {
    const path = "/cars/" + make.slug;
    makesIn[SiteSnapshotFormat.shardOf(path)]?.push(make);

    for (const entry of make.models)
      modelsIn[SiteSnapshotFormat.shardOf(path + "/" + entry.slug)]?.push({ make, entry });
  }

  // Built one at a time as it is written: all of them together do not fit in a Worker.
  const shard = Effect.fnUntraced(function* (number: number) {
    const models: CarShard["models"][number][] = [];

    for (const { make, entry } of modelsIn[number] ?? []) {
      const key = vehicleModelKey({ make: make.name, model: entry.name });
      const { totals: counted, arrivals, bodyClasses } = yield* totals.model(key ?? "");
      const page = modelDetail(make, entry, counted, arrivals, contexts, dates);

      if (!page)
        return yield* new SiteBuildFailed({
          message: `The cars counted for /cars/${make.slug}/${entry.slug} differ from its make page. The site keeps its last version; check how the two name this model.`,
        });

      const bodyTypes = bodyTypesOf(page.arrivals, ({ vin }) => bodyClasses.get(vin));

      models.push({
        ...page,
        bodyTypes: Object.fromEntries(
          page.arrivals.map(({ vin }) => [VehicleKey.publicId(vin), bodyTypes.get(vin) ?? null]),
        ),
      });
    }

    return { makes: makesIn[number] ?? [], models } satisfies CarShard;
  });

  const checks = new Map(yards.map((yard) => [yardKey(yard), yard.check]));
  const mapYards = landingYards(yards);

  const recent = totals.newest().map(({ vin: _vin, ...car }) => {
    const check = checks.get(yardKey({ source: car.source, code: car.locationCode }));

    return {
      ...car,
      checkedAt: check ? check.at : (dates.get(car.source) ?? null),
      checkUnknown: check?.at === null,
    };
  });

  const links = (
    groups: readonly { name: string; slug: string; yards: readonly unknown[] }[],
    root: string,
  ) =>
    groups.map((group) => ({
      name: group.name,
      href: root + group.slug,
      yards: group.yards.length,
    }));

  const objects: SiteObjects = {
    directory: { regions, chains },
    landing: {
      yards: mapYards,
      recentVehicles: landingArrivals(recent, mapYards, now),
      regions: links(regions.regions, "/junkyards/"),
      chains: links(chains, "/chains/"),
    },
    overview: {
      board: boardFromMakePages(makes),
      topModels: topIndexableModels(makes, 18),
      browse: {
        regions: regions.regions.map(({ name, slug }) => ({ name, href: "/junkyards/" + slug })),
        makes: makes.slice(0, 12).map(({ name, slug }) => ({ name, href: "/cars/" + slug })),
      },
    },
    carSitemap: { paths: totals.sitemapPaths(), published: directory.carsPublishedAt },
    routes: {
      makes: makeRoutes(makes, formerMakes),
      models: modelRoutesFromRetired(makes, formerModels),
    },
  };

  return {
    fellBack,
    leftOut,
    carsAt,
    objects,
    shard,
  };
});
