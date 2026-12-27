import { MakePages } from "@junkyard-index/inventory/make-pages";
import { MakeRoutes } from "@junkyard-index/inventory/make-route";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Schema } from "effect";
import { count, date, plural } from "./inventory-format.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const catalog = Schema.fromJsonString(Schema.Struct({ pages: MakePages, routes: MakeRoutes }));

export async function readMakeCatalog() {
  if (process.env.MAKE_CATALOG_SHA256 === undefined) return null;
  const expected = Schema.decodeUnknownSync(digest)(process.env.MAKE_CATALOG_SHA256);
  const body = await readFile(".astro/" + expected + ".json", "utf8");

  if (createHash("sha256").update(body).digest("hex") !== expected)
    throw new Error("Make catalog checksum mismatch. Rebuild the verified inventory input.");

  return Schema.decodeUnknownSync(catalog)(body);
}

export type MakePage = (typeof MakePages.Type)[number];

export type CommonModelLink = {
  readonly title: string;
  readonly href: string;
  readonly count: number;
};

export function topIndexableModels(pages: readonly MakePage[], limit: number): CommonModelLink[] {
  const seen = new Set<string>();
  const models: CommonModelLink[] = [];

  for (const page of pages) {
    if (!page.indexable) continue;

    for (const model of page.models) {
      if (!model.indexable || model.count <= 0) continue;
      const href = `/cars/${page.slug}/${model.slug}`;

      if (seen.has(href)) continue;
      seen.add(href);
      models.push({ title: model.title, href, count: model.count });
    }
  }

  return models
    .toSorted((a, b) => b.count - a.count || a.title.localeCompare(b.title))
    .slice(0, limit);
}

function listPreview(items: readonly string[]) {
  if (items.length === 0) return "";

  if (items.length === 1) return `, including ${items[0]}`;

  if (items.length === 2) return `, including ${items[0]} and ${items[1]}`;

  return `, including ${items[0]}, ${items[1]}, and ${items[2]}`;
}

export function describeMake(page: MakePage) {
  const yardSuffix = page.totalYards > 0 ? ` (${plural(page.totalYards, "Yard", "Yards")})` : "";

  const title = `${page.name} Junkyard Inventory: ${plural(page.count, "Vehicle", "Vehicles")}${yardSuffix}`;
  const vehicles = `${count(page.count)} live ${page.name} ${page.count === 1 ? "vehicle" : "vehicles"}`;
  const topModels = listPreview(page.models.slice(0, 3).map((model) => model.name));

  const description = `Search ${vehicles} at ${plural(page.totalYards, "salvage yard", "salvage yards")}${topModels}. See counts by model, VINs, and yard locations.${page.latest === null ? "" : " Updated " + date(page.latest) + "."}`;

  return { title, description };
}
