// Render policy from an operator-retained winning census. This command has
// no network transport and never inserts or updates shared budget rows.
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  UrgiisCensus,
  urgiisRevalidationCars,
} from "../../src/server/ingestion/urgiis-census";
import { URGIIS_TENANTS } from "../../src/server/ingestion/urgiis-configuration";
import { UrgiisCursor } from "../../src/server/ingestion/urgiis-cursor";
import {
  urgiisFingerprint,
  urgiisTasks,
} from "../../src/server/ingestion/urgiis-traversal";
import { urgiisWireUrl } from "../../src/server/ingestion/urgiis-model-route";

const [file, cursorFile, yard] = z
  .tuple([z.string(), z.string(), z.string()])
  .parse(process.argv.slice(2));
const cursor = UrgiisCursor.fromWire(await readFile(cursorFile, "utf8"));
const raw = z
  .object({ checkpointState: z.unknown() })
  .parse(JSON.parse(gunzipSync(await readFile(file)).toString("utf8")));
const census = UrgiisCensus.parse(
  raw.checkpointState,
  URGIIS_TENANTS,
  Date.now(),
);
if (
  cursor.phase !== "complete" ||
  !cursor.stateHash ||
  urgiisFingerprint(census) !== cursor.stateHash
)
  throw new Error(
    "Supply the exact accepted source cursor and its matching terminal census.",
  );
const site = URGIIS_TENANTS.find((t) => t.yard.code === yard);
const previous = census.tenants.find((t) => t.code === site?.code);
const verdict = cursor.completed.find((x) => x.code === site?.code);
if (!site || !previous || !verdict || !("accepted" in verdict))
  throw new Error(
    "The selected yard has no accepted terminal census in this run.",
  );
const observed = new Map([
  ["eagle", 3],
  ["linders", 215],
  ["chuckran", 162],
  ["ace-st-paul", 141],
  ["chucks", 157],
  ["higgins", 123],
  ["lambert", 200],
  ["norbs", 291],
  ["stroud", 172],
  ["tilghmans", 170],
  ["fitz", 120],
  ["united", 240],
  ["ace-iowa", 200],
  ["lentini", 220],
  ["dings", 160],
  ["premier", 160],
  ["junior-sinn", 190],
  ["az", 120],
]);
const dailyLimit = observed.get(site.code);
if (!dailyLimit) throw new Error("No observed ordinary budget for this yard.");
const targets = new Set<string>();
for (const task of urgiisTasks(previous.entries, site)) {
  targets.add(urgiisWireUrl(new URL(task.url).pathname, site));
  if (task.kind === "model") {
    const recheck = urgiisRevalidationCars(
      task,
      previous.entries,
      previous,
      site,
    );
    for (const car of recheck?.cars ?? [])
      targets.add(urgiisWireUrl(new URL(car.url).pathname, site));
  }
}
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
console.log(
  JSON.stringify({
    source: "urgiis",
    yard,
    host: new URL(site.origin).hostname,
    baselineDay: "2026-12-01",
    maxHostSends: dailyLimit,
    maxYardSends: dailyLimit,
    hostScope: "host:" + new URL(site.origin).hostname,
    yardScope: "yard:" + yard,
    requiresSharedLane: site.code === "lambert" ? "urg:66.42.115.19" : null,
    deferredModels: verdict.deferred ?? 0,
    pacingMs: Math.max(3500, site.pacingMs),
    censusHash: cursor.stateHash,
    publicationHeld: ["eagle", "higgins"].includes(site.code),
    sharedWith: site.code === "lambert" ? ["pratt"] : [],
    method: "GET",
    requestBodySha256: sha(""),
    localYards: [yard],
    targetSha256: [...targets].sort().map(sha),
  }),
);
