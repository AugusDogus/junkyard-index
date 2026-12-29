import { CityDirectory } from "@junkyard-index/inventory/city-directory";
import { resolveMake } from "@junkyard-index/inventory/make-route";
import { resolveModel } from "@junkyard-index/inventory/model-route";
import { Slug } from "@junkyard-index/inventory/slug";
import type { ModelPage } from "@junkyard-index/marketing/model-catalog";
import type { SitePage } from "@junkyard-index/marketing/site-page";
import { Effect } from "effect";
import {
  kept,
  readDecoded,
  SnapshotUnavailable,
  type SnapshotReader,
} from "../yard-snapshots/reader.ts";
import { type SiteObjects, SiteSnapshotFormat } from "./format.ts";
import { readSiteIndex } from "./reader.ts";

/** A model page before its drawings are at hand, which the Worker reads from its own files. */
type Model = { readonly kind: "model"; readonly page: ModelPage; readonly now: number };

type Page = Exclude<SitePage, { kind: "model" }> | Model;

export type SiteAnswer =
  | { readonly kind: "page"; readonly path: string; readonly page: Page }
  /** `head` is the page whose title and description the redirect carries. */
  | {
      readonly kind: "redirect";
      readonly to: string;
      readonly head: { readonly path: string; readonly page: Page } | null;
    };

/** The page at a state, city or chain URL, or null when there is none. */
function directoryPage(
  path: string,
  { regions: pages, chains }: SiteObjects["directory"],
): Page | null {
  if (path === "/junkyards") return { kind: "directory", pages, chains };

  if (path === "/chains") return { kind: "chains", chains };

  const [, root, slug, city, citySlug] = path.split("/");

  if (root === "chains") {
    const chain = chains.find((entry) => entry.slug === slug);

    return chain ? { kind: "chain", chain } : null;
  }

  const region = pages.regions.find((entry) => entry.slug === slug);

  if (!region) return null;

  if (city === undefined) return { kind: "region", region };
  const cities = CityDirectory.group(region.slug, region.yards, (yard) => yard.count);
  const found = cities.find((entry) => entry.slug === citySlug);

  if (!found) return null;

  return {
    kind: "city",
    region,
    city: found,
    otherCities: cities.flatMap((other) =>
      other.slug === found.slug
        ? []
        : [
            {
              name: other.name,
              href: other.href,
              yards: other.yards.length,
              vehicles: other.vehicles,
            },
          ],
    ),
  };
}

const directoryPath = /^\/(?:junkyards|chains)(?:\/[^/]+)?$|^\/junkyards\/[^/]+\/city\/[^/]+$/u;

const carPath = /^\/cars\/([^/]+)(?:\/([^/]+))?$/u;
const singlePages = new Set(["/", "/map", "/cars", "/pricing"]);

/** Whether a path is answered from the site snapshot. Only its slugs may be percent-encoded. */
export const isSitePath = (path: string) =>
  singlePages.has(path) || directoryPath.test(path) || carPath.test(path);

export const createSitePages = () => {
  const readDirectory = kept(1, SiteSnapshotFormat.decodeDirectory);
  const readLanding = kept(1, SiteSnapshotFormat.decodeLanding);
  const readOverview = kept(1, SiteSnapshotFormat.decodeOverview);
  const readRoutes = kept(1, SiteSnapshotFormat.decodeRoutes);
  const readCars = kept(16, SiteSnapshotFormat.decodeCars);

  const readCarPage = Effect.fnUntraced(function* (
    reader: SnapshotReader,
    makeSlug: string,
    modelSlug: string | undefined,
  ) {
    const { cars, carsAt, objects } = yield* readSiteIndex(reader);

    const pageAt = Effect.fnUntraced(function* (path: string) {
      const key = cars[SiteSnapshotFormat.shardOf(path)];

      if (key === undefined)
        return yield* new SnapshotUnavailable({
          message: `The site index names no object for ${path}. The next refresh rebuilds it.`,
        });

      const { makes, models } = yield* readCars(reader, key);
      const [, , make, model] = path.split("/");

      if (model === undefined) {
        const page = makes.find((entry) => entry.slug === make);

        return page ? { kind: "make" as const, page } : null;
      }

      const page = models.find((entry) => entry.make.slug === make && entry.model.slug === model);

      return page ? { kind: "model" as const, page, now: carsAt } : null;
    });

    const path = ["/cars", makeSlug, modelSlug].filter((part) => part !== undefined).join("/");
    const page = yield* pageAt(path);

    if (page) return { kind: "page", path, page } satisfies SiteAnswer;

    const routes = yield* readRoutes(reader, objects.routes);
    let to: string | null = null;

    if (modelSlug === undefined) {
      const route = resolveMake(routes.makes, makeSlug);

      if (route?.kind === "retired")
        return { kind: "redirect", to: route.destination, head: null } satisfies SiteAnswer;
      to = route && "/cars/" + route.slug;
    } else {
      const route = resolveModel(routes.models, makeSlug, modelSlug);

      if (route?.kind === "retired")
        return { kind: "redirect", to: route.href, head: null } satisfies SiteAnswer;
      to = route && route.href;
    }

    if (to === null) return null;
    const target = to === path ? null : yield* pageAt(to);

    // Never a 404 for a car page the routes know: that would drop it from Google.
    if (!target)
      return yield* new SnapshotUnavailable({
        message: `The routes name ${to} and no stored page has it. The next refresh rebuilds it.`,
      });

    return {
      kind: "redirect",
      to,
      head: {
        path: `/build-data/${target.kind}-redirect${to.slice("/cars".length)}`,
        page: target,
      },
    } satisfies SiteAnswer;
  });

  return {
    /** For a path `isSitePath` accepts. Null when there is no such page. */
    answer: Effect.fnUntraced(function* (reader: SnapshotReader, requested: string) {
      const path = Slug.decodeUnreserved(requested);
      const page = (found: Page): SiteAnswer => ({ kind: "page", path, page: found });

      if (singlePages.has(requested)) {
        const { objects } = yield* readSiteIndex(reader);

        if (path === "/pricing") {
          const { regions } = yield* readDirectory(reader, objects.directory);

          return page({ kind: "pricing", regions });
        }

        if (path === "/map") {
          const { yards } = yield* readLanding(reader, objects.landing);

          return page({ kind: "map", yards });
        }

        const { board, topModels } = yield* readOverview(reader, objects.overview);

        if (path === "/cars") return page({ kind: "cars", board, topModels });
        const inventory = yield* readLanding(reader, objects.landing);

        return page({ kind: "landing", inventory, topModels: topModels.slice(0, 12) });
      }

      if (directoryPath.test(path)) {
        const { objects } = yield* readSiteIndex(reader);
        const found = directoryPage(path, yield* readDirectory(reader, objects.directory));

        return found && page(found);
      }

      const [, make, model] = carPath.exec(path) ?? [];

      return make === undefined ? null : yield* readCarPage(reader, make, model);
    }),

    /** The state and make links the search page shows. */
    browse: Effect.fnUntraced(function* (reader: SnapshotReader) {
      const { objects } = yield* readSiteIndex(reader);

      return (yield* readOverview(reader, objects.overview)).browse;
    }),

    carSitemap: Effect.fnUntraced(function* (reader: SnapshotReader) {
      const { objects } = yield* readSiteIndex(reader);

      return yield* readDecoded(reader, objects.carSitemap, SiteSnapshotFormat.decodeCarSitemap);
    }),
  };
};
