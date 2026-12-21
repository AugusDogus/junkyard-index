import { ModelDetail } from "@junkyard-index/inventory/model-detail";
import { ModelRoutes } from "@junkyard-index/inventory/model-route";
import { Schema } from "effect";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { count, date, plural } from "./inventory-format.ts";

const catalog = Schema.fromJsonString(
  Schema.Struct({
    capturedAt: Schema.Int,
    pages: Schema.NonEmptyArray(ModelDetail),
    routes: ModelRoutes,
  }),
);

export async function readModelCatalog() {
  if (process.env.MODEL_CATALOG_SHA256 === undefined) return null;

  const hash = Schema.decodeUnknownSync(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)))(
    process.env.MODEL_CATALOG_SHA256,
  );

  const body = await readFile(".astro/" + hash + ".json", "utf8");

  if (createHash("sha256").update(body).digest("hex") !== hash)
    throw new Error("Model catalog checksum mismatch. Rebuild the verified inventory input.");

  return Schema.decodeUnknownSync(catalog)(body);
}

export type ModelPage = typeof ModelDetail.Type;

export type ModelYard = ModelPage["yards"][number];

export const years = (range: { minYear: number; maxYear: number }) =>
  range.minYear === range.maxYear ? String(range.minYear) : range.minYear + " to " + range.maxYear;

const compactYears = (range: { minYear: number; maxYear: number }) =>
  range.minYear === range.maxYear ? String(range.minYear) : range.minYear + "-" + range.maxYear;

const stale = (at: number | null, now: number) => at !== null && now - at > 36 * 3_600_000;

const oldLabel = (at: number | null, now: number) =>
  at !== null && stale(at, now)
    ? "Last checked " + plural(Math.floor((now - at) / 86_400_000), "day", "days") + " ago"
    : null;

export function yardLabel(yard: ModelYard, now: number) {
  return yard.checkUnknown ? "Last check unknown" : oldLabel(yard.checkedAt, now);
}

export function describeModel(page: ModelPage, now: number) {
  const { model, yards } = page;

  const latest = yards.reduce<number | null>(
    (last, y) => (y.publishedAt === null ? last : Math.max(last ?? y.publishedAt, y.publishedAt)),
    null,
  );

  const current = yards.filter((y) => y.publishedAt !== null && !stale(y.publishedAt, now)).length;
  const name = model.title;
  const yearRange = compactYears(model);
  const title = `${name} Junkyard Inventory: ${count(model.count)} in Stock (${yearRange})`;

  const description =
    plural(model.count, `${name} donor vehicle`, `${name} donor vehicles`) +
    ` (${yearRange}) at ` +
    plural(yards.length, "salvage yard", "salvage yards") +
    ". See newest arrivals, photos, VINs, and yard row numbers." +
    (latest === null ? "" : " Updated " + date(latest) + ".");

  return { title, description, latest, current, stale: oldLabel(latest, now) };
}

export function modelRegions(yards: readonly ModelYard[]) {
  const groups = new Map<string, ModelYard[]>();

  for (const yard of yards) {
    const group = groups.get(yard.region.name);

    if (group) group.push(yard);
    else groups.set(yard.region.name, [yard]);
  }

  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right));
}
