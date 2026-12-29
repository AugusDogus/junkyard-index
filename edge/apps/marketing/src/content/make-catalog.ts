import type { MakePages } from "@junkyard-index/inventory/make-pages";
import { count, date, plural } from "./inventory-format.ts";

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
