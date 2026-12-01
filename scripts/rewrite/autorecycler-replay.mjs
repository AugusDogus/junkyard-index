import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { execFileSync } from "node:child_process";
import { decodeArioDirectory, decodeArioGroup, arioOwner } from "../../edge/packages/crawlers/src/autorecycler/ario.ts";
import { splitArioWindow, assessArioYard } from "../../edge/packages/crawlers/src/autorecycler/census.ts";
import { ARIO_CUSTOMER_YARDS } from "../../edge/packages/crawlers/src/autorecycler/yards.ts";
import { decodeLegacyPage, legacyWindow, decodeLegacyOwners, legacyOwners, assessLegacyHit } from "../../edge/packages/crawlers/src/autorecycler/legacy.ts";

const pin = resolve(process.argv[2] ?? ".reference/junkyard-index");
const revision = "564e6ffc2515cf14820ade8c9c727e0bf88ec004";
if (execFileSync("git", ["-C", pin, "rev-parse","HEAD"], {encoding:"utf8"}).trim() !== revision)
  throw Error("AutoRecycler oracle checkout differs from the pinned revision");
const folder = join(pin, "src/server/ingestion");
const load = async name => {
  const bytes = await readFile(join(folder, "fixtures/ario", name));
  return JSON.parse((name.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString());
};
const require = createRequire(join(pin, "package.json"));
const { Effect } = require("effect");
const { streamArioYard } = await import(join(folder,"autorecycler-ario-connector.ts"));
const { transformAutorecyclerMsearchHit } = await import(join(folder,"autorecycler-transform.ts"));
const { parseOrgGeoFromOrganizationDoc } = await import(join(folder,"autorecycler-geo.ts"));
const { inventoryVin } = await import(join(folder,"inventory-vin.ts"));
const rawDirectory = await load("yards.json");
const directory = decodeArioDirectory(rawDirectory);
const asOf = Date.parse("2026-11-15T12:00:00Z");
const summary = { arioYards: 0, arioPublishing: 0, arioVehicles: 0, arioRejected: 0, arioDuplicates: 0, arioExcluded: 0,
  arioWindows:0, legacyYards:0, legacyVehicles:0, legacyRejected:0, legacyExcluded:0, vehicleFields:0 };
for (const [index, yard] of ARIO_CUSTOMER_YARDS.entries()) {
  const saved = await load(yard.slug + ".json.gz");
  let opened = false;
  const client = {
    yards: async () => rawDirectory,
    page: async (_slug,offset) => {
      const key = offset === 0 && opened ? "closing" : String(offset);
      if (offset === 0) opened = true;
      if (!saved[key]) throw Error("Missing original Ario rank window for " + yard.slug);
      return saved[key];
    },
  };
  const expected = [];
  const oracle = await Effect.runPromise(streamArioYard({ yardIndex:index, asOf,
    onBatch: batch => Effect.sync(() => expected.push(...batch)) },client));
  const read = (key, offset) => splitArioWindow([yard],offset,decodeArioGroup(saved[key]))[0];
  const opening = read("0",0);
  const windows = [opening];
  for(let offset=100;offset<opening.total;offset+=100) windows.push(read(String(offset),offset));
  const result = assessArioYard(yard,arioOwner(yard,directory),windows,read("closing",0),null,asOf);
  if (result.selection !== oracle.selection || result.processed !== oracle.accounting.recordsProcessed ||
      result.rejected !== oracle.accounting.recordsRejected || result.excluded !== oracle.accounting.recordsExcluded ||
      result.duplicates !== oracle.accounting.duplicateVehicles || !isDeepStrictEqual(expected,result.vehicles))
    throw Error("Ario publication differs at " + yard.slug);
  summary.arioYards++;
  if(result.selection === "ario") summary.arioPublishing++;
  summary.arioVehicles += expected.length;
  summary.arioWindows += windows.length + 1;
  summary.arioRejected += result.rejected;
  summary.arioDuplicates += result.duplicates;
  summary.arioExcluded += result.excluded;
  for (const vehicle of expected) summary.vehicleFields += Object.keys(vehicle).length;
}
const owners = await load("legacy-active-orgs.json");
const candidateOwners = legacyOwners(owners.docs.map(doc=>doc._id),decodeLegacyOwners(owners));
const legacyGeo = new Map();
for (const doc of owners.docs) {
  const key = "1348695171700984260__LOOKUP__" + doc._id;
  const geo = parseOrgGeoFromOrganizationDoc(doc,key);
  if (!geo) throw Error("Legacy organization lacks owned coordinates");
  legacyGeo.set(key,geo);
}
summary.legacyYards = legacyGeo.size;
const eligible = new Set(legacyGeo.keys());
let before = null;
for (const name of ["legacy-active-0.json.gz","legacy-active-1.json.gz","legacy-active-2.json"]) {
  const raw = await load(name);
  const window = legacyWindow(decodeLegacyPage(raw),before);
  before = window.next;
  for (const hit of window.hits) {
    const result = assessLegacyHit(hit,candidateOwners,eligible);
    const src = hit._source;
    const location = legacyGeo.get(src?.organization_custom_organization);
    const oracle = location && transformAutorecyclerMsearchHit(src,location);
    const vin = oracle && inventoryVin(oracle.vin,String(oracle.year));
    if (vin && (!isDeepStrictEqual({...oracle,vin},result.vehicle))) throw Error("Legacy vehicle projection differs");
    if (!vin && result.kind === "accepted") throw Error("Unrepresented legacy row was emitted");
    if (result.kind === "accepted") { summary.legacyVehicles++; summary.vehicleFields += Object.keys(result.vehicle).length; }
    else if(result.kind === "excluded") summary.legacyExcluded++;
    else if(result.kind === "rejected") summary.legacyRejected++;
  }
}
if (before !== null || summary.legacyVehicles !== 723 || summary.legacyRejected !== 26 || summary.legacyExcluded !== 3)
  throw Error("The scoped legacy replay differs from pinned publication accounting");
console.log(JSON.stringify(summary));
