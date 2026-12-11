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

export function describeMake(page: MakePage) {
  const title = `${page.name} Junkyard Inventory: ${plural(page.count, "Vehicle", "Vehicles")}`;
  const vehicles = `${count(page.count)} ${page.name} ${page.count === 1 ? "vehicle" : "vehicles"}`;
  const description = `${vehicles} at ${plural(page.totalYards, "salvage yard", "salvage yards")}, by model, with the yards that have the most.${page.latest === null ? "" : " Updated " + date(page.latest) + "."}`;

  return { title, description };
}
