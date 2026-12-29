import { CityDirectory } from "@junkyard-index/inventory/city-directory";
import { Slug } from "@junkyard-index/inventory/slug";
import type { SitePage } from "@junkyard-index/marketing/site-page";
import { Effect } from "effect";
import { kept, type SnapshotReader } from "../yard-snapshots/reader.ts";
import { SiteSnapshotFormat, type DirectoryPages } from "./format.ts";
import { readSiteIndex } from "./reader.ts";

/** The page at a state, city or chain URL, or null when there is none. */
function directoryPage(path: string, { regions: pages, chains }: DirectoryPages): SitePage | null {
  if (path === "/junkyards") return { kind: "directory", pages, chains };

  if (path === "/chains") return { kind: "chains", chains };

  const [, root, first, city, second, ...rest] = path.split("/");

  if (!first || rest.length > 0) return null;
  const slug = Slug.decodeUnreserved(first);

  if (root === "chains" && city === undefined) {
    const chain = chains.find((entry) => entry.slug === slug);

    return chain ? { kind: "chain", chain } : null;
  }

  const region = root === "junkyards" ? pages.regions.find((entry) => entry.slug === slug) : null;

  if (!region) return null;

  if (city === undefined) return { kind: "region", region };

  if (city !== "city" || !second) return null;
  const cities = CityDirectory.group(region.slug, region.yards, (yard) => yard.count);
  const citySlug = Slug.decodeUnreserved(second);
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

const isDirectoryPath = (path: string) =>
  /^\/(?:junkyards|chains)(?:\/[^/]+)?$|^\/junkyards\/[^/]+\/city\/[^/]+$/u.test(path);

export const createSitePages = () => {
  const readDirectory = kept(1, SiteSnapshotFormat.decodeDirectory);

  /** Undefined for a path this does not serve, null for one it serves that has no page. */
  return Effect.fnUntraced(function* (reader: SnapshotReader, path: string) {
    if (!isDirectoryPath(path)) return undefined;

    const index = yield* readSiteIndex(reader);

    return directoryPage(path, yield* readDirectory(reader, index.directory));
  });
};
