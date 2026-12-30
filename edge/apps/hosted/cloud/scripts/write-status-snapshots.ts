import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type SiteIndex, SiteSnapshotFormat } from "../src/site-snapshots/format.ts";
import type { FilterLists } from "../src/yard-snapshots/filter-lists.ts";
import { type SnapshotIndex, YardSnapshotFormat } from "../src/yard-snapshots/format.ts";
import { pack } from "../src/yard-snapshots/objects.ts";

/** Writes what `/api/status` reads from storage, as a run that finished now would leave them. */
const [folder] = process.argv.slice(2);

if (!folder) throw new Error("Usage: bun run write:status-snapshots <folder>");

const write = (
  key: string,
  value: SnapshotIndex | SiteIndex | typeof FilterLists.Type | readonly [],
) => {
  const file = join(folder, key);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, pack(JSON.stringify(value)));
};

const now = Date.now();

write(YardSnapshotFormat.indexKey, {
  revision: "fixture",
  committedAt: now,
  taxonomy: "fixture",
  directory: "fixture",
  yards: {
    "/junkyards/illinois/fixture": {
      source: "northwest",
      code: "fixture",
      marker: "fixture",
      hidden: false,
      content: { context: "fixture", cars: "fixture" },
    },
  },
  redirects: {},
  stuck: [],
  syncedAt: now,
});

write(YardSnapshotFormat.filtersKey, {
  makes: ["Ford"],
  colors: [],
  states: ["Illinois"],
  yards: ["Fixture"],
  sources: ["northwest"],
});

write(YardSnapshotFormat.matchesKey, []);

write(SiteSnapshotFormat.indexKey, {
  revision: "fixture",
  release: 0,
  builtAt: now,
  carsAt: now,
  objects: {
    directory: "fixture",
    landing: "fixture",
    overview: "fixture",
    carSitemap: "fixture",
    routes: "fixture",
  },
  cars: [],
});
