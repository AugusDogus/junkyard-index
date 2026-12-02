import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { execFileSync } from "node:child_process";
import {
  decodeArioDirectory,
  decodeArioGroup,
  arioOwner,
} from "../../edge/packages/crawlers/src/autorecycler/ario.ts";
import {
  splitArioWindow,
  assessArioYard,
} from "../../edge/packages/crawlers/src/autorecycler/census.ts";
import { ARIO_CUSTOMER_YARDS } from "../../edge/packages/crawlers/src/autorecycler/yards.ts";
import {
  decodeLegacyPage,
  legacyWindow,
  decodeLegacyOwners,
  legacyOwners,
  assessLegacyHit,
} from "../../edge/packages/crawlers/src/autorecycler/legacy.ts";

const pin = resolve(process.argv[2] ?? ".reference/autorecycler-production");
const lock = JSON.parse(await readFile(new URL("../../references.lock.json", import.meta.url), "utf8"));
const revision = lock.references.find(
  (reference) => reference.name === "autorecycler-production",
)?.revision;
if (execFileSync("git", ["-C", pin, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== revision)
  throw Error("AutoRecycler oracle checkout differs from the pinned revision");
const folder = join(pin, "src/server/ingestion");
const load = async (name) => {
  const bytes = await readFile(join(folder, "fixtures/ario", name));
  return JSON.parse((name.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString());
};
const require = createRequire(join(pin, "package.json"));
const { Effect } = require("effect");
const { streamArioYard } = await import(join(folder, "autorecycler-ario-connector.ts"));
const { transformAutorecyclerMsearchHit } = await import(join(folder, "autorecycler-transform.ts"));
const { parseOrgGeoFromOrganizationDoc } = await import(join(folder, "autorecycler-geo.ts"));
const { inventoryVin } = await import(join(folder, "inventory-vin.ts"));
const rawDirectory = await load("yards.json");
const directory = decodeArioDirectory(rawDirectory);
const asOf = Date.parse("2026-11-15T12:00:00Z");
const summary = {
  arioYards: 0,
  arioPublishing: 0,
  arioVehicles: 0,
  arioRejected: 0,
  arioDuplicates: 0,
  arioExcluded: 0,
  arioWindows: 0,
  legacyYards: 0,
  legacyVehicles: 0,
  legacyRejected: 0,
  legacyExcluded: 0,
  vehicleFields: 0,
};
for (const [index, yard] of ARIO_CUSTOMER_YARDS.entries()) {
  const saved = await load(yard.slug + ".json.gz");
  let opened = false;
  const client = {
    yards: async () => rawDirectory,
    page: async (_slug, offset) => {
      const key = offset === 0 && opened ? "closing" : String(offset);
      if (offset === 0) opened = true;
      if (!saved[key]) throw Error("Missing original Ario rank window for " + yard.slug);
      return saved[key];
    },
  };
  const expected = [];
  const oracle = await Effect.runPromise(
    streamArioYard(
      { yardIndex: index, asOf, onBatch: (batch) => Effect.sync(() => expected.push(...batch)) },
      client,
    ),
  );
  const read = (key, offset) => splitArioWindow([yard], offset, decodeArioGroup(saved[key]))[0];
  const opening = read("0", 0);
  const windows = [opening];
  for (let offset = 100; offset < opening.total; offset += 100)
    windows.push(read(String(offset), offset));
  const result = assessArioYard(
    yard,
    arioOwner(yard, directory),
    windows,
    read("closing", 0),
    null,
    asOf,
  );
  if (
    result.selection !== oracle.selection ||
    result.processed !== oracle.accounting.recordsProcessed ||
    result.rejected !== oracle.accounting.recordsRejected ||
    result.excluded !== oracle.accounting.recordsExcluded ||
    result.duplicates !== oracle.accounting.duplicateVehicles ||
    !isDeepStrictEqual(expected, result.vehicles)
  )
    throw Error("Ario publication differs at " + yard.slug);
  summary.arioYards++;
  if (result.selection === "ario") summary.arioPublishing++;
  summary.arioVehicles += expected.length;
  summary.arioWindows += windows.length + 1;
  summary.arioRejected += result.rejected;
  summary.arioDuplicates += result.duplicates;
  summary.arioExcluded += result.excluded;
  for (const vehicle of expected) summary.vehicleFields += Object.keys(vehicle).length;
}
const owners = await load("legacy-active-orgs.json");
const candidateOwners = legacyOwners(
  owners.docs.map((doc) => doc._id),
  decodeLegacyOwners(owners),
);
const legacyGeo = new Map();
for (const doc of owners.docs) {
  const key = "1348695171700984260__LOOKUP__" + doc._id;
  const geo = parseOrgGeoFromOrganizationDoc(doc, key);
  if (!geo) throw Error("Legacy organization lacks owned coordinates");
  legacyGeo.set(key, geo);
}
summary.legacyYards = legacyGeo.size;
const eligible = new Set(legacyGeo.keys());
let before = null;
for (const name of ["legacy-active-0.json.gz", "legacy-active-1.json.gz", "legacy-active-2.json"]) {
  const raw = await load(name);
  const window = legacyWindow(decodeLegacyPage(raw), before);
  before = window.next;
  for (const hit of window.hits) {
    const result = assessLegacyHit(hit, candidateOwners, eligible);
    const src = hit._source;
    const location = legacyGeo.get(src?.organization_custom_organization);
    const oracle = location && transformAutorecyclerMsearchHit(src, location);
    const vin = oracle && inventoryVin(oracle.vin, String(oracle.year));
    if (vin && !isDeepStrictEqual({ ...oracle, vin }, result.vehicle))
      throw Error("Legacy vehicle projection differs");
    if (!vin && result.kind === "accepted") throw Error("Unrepresented legacy row was emitted");
    if (result.kind === "accepted") {
      summary.legacyVehicles++;
      summary.vehicleFields += Object.keys(result.vehicle).length;
    } else if (result.kind === "excluded") summary.legacyExcluded++;
    else if (result.kind === "rejected") summary.legacyRejected++;
  }
}
if (
  before !== null ||
  summary.legacyVehicles !== 723 ||
  summary.legacyRejected !== 26 ||
  summary.legacyExcluded !== 3
)
  throw Error("The scoped legacy replay differs from pinned publication accounting");
console.log(JSON.stringify(summary));

// The original Ario windows span several qualification dates. Regroup them for
// the normal source without presenting the composite as one physical HTTP run.
const { runAutoRecyclerDay, encodeArioWindow } =
  await import("../../edge/packages/crawlers/src/autorecycler/daily.ts");
const { Effect: EdgeEffect } = createRequire(
  resolve(import.meta.dirname, "../../edge/packages/crawlers/package.json"),
)("effect");
const sourceClock = Date.parse("2026-11-15T21:55:00Z");
const files = new Map();
for (const yard of ARIO_CUSTOMER_YARDS) files.set(yard.slug, await load(yard.slug + ".json.gz"));
async function runComposite(mutation) {
  const windows = new Map();
  const staged = new Map();
  const reads = new Map();
  let origin = 0;
  let protectedVins = 0;
  const runId = crypto.randomUUID();
  const get = async (request) => {
    const key = JSON.stringify(request);
    if (reads.has(key)) return reads.get(key);
    let body;
    if (request.kind === "directory") body = rawDirectory;
    if (request.kind === "organizations") body = owners;
    if (request.kind === "ranks") {
      const rank = request.phase === "closing" ? "closing" : String(request.offset);
      const pages = request.yards.map((yard) => files.get(yard.slug)[rank]);
      if (pages.some((page) => !page)) throw Error("Missing recorded rank window");
      body = {
        items: pages.flatMap((page) => page.items),
        total: pages.reduce((sum, p) => sum + p.total, 0),
        yards_meta: pages.flatMap((page) => page.yards_meta),
      };
      if (mutation === "owner" && request.phase === "closing")
        body.items = body.items.map((item, index) =>
          index === 0 ? { ...item, yard_id: ARIO_CUSTOMER_YARDS[1].id } : item,
        );
    }
    if (request.kind === "legacy" || request.kind === "freshness") {
      const suffix = request.kind === "legacy" ? "active" : "fresh";
      const total = suffix === "active" ? 3 : 2;
      let prior = null;
      for (let index = 0; index < total; index++) {
        const filename =
          "legacy-" +
          suffix +
          "-" +
          index +
          (suffix === "active" && index < 2 ? ".json.gz" : ".json");
        const candidate = await load(filename);
        if (index === 0 ? request.before === null : request.before === prior) {
          body = candidate;
          break;
        }
        prior = candidate.responses[0].hits.hits.at(-1)?._id;
      }
      if (
        mutation === "terminal" &&
        request.kind === "legacy" &&
        body?.responses[0].hits.hits.length === 0
      )
        throw Error("Missing empty legacy receipt");
    }
    if (!body) throw Error("Native request has no saved body");
    origin++;
    const value = JSON.stringify(body);
    reads.set(key, value);
    return value;
  };
  const run = {
    runId,
    asOf: sourceClock,
    previous: new Map(),
    read: get,
    saveWindow: async (key, window) => {
      const encoded = encodeArioWindow(window);
      if (windows.has(key) && windows.get(key) !== encoded) throw Error("Conflicting saved window");
      windows.set(key, encoded);
    },
    readWindow: async (key) => {
      if (!windows.has(key)) throw Error("Missing saved window");
      return windows.get(key);
    },
    stage: async (key, vehicles, observations) => {
      staged.set(key, vehicles);
      protectedVins += observations.length;
    },
  };
  const verdict = await EdgeEffect.runPromise(runAutoRecyclerDay(run));
  const expectedPath = process.argv[3];
  if (!mutation && expectedPath) {
    const previous = new Map();
    for (const code of (await readFile(expectedPath, "utf8")).split("\n").filter(Boolean))
      previous.set(code, (previous.get(code) ?? 0) + 1);
    const differences = [];
    for (const code of new Set([...previous.keys(), ...Object.keys(verdict.counts)])) {
      const legacy = previous.get(code) ?? 0;
      const compared = verdict.counts[code] ?? 0;
      differences.push({
        code,
        legacy,
        compared,
        delta: compared - legacy,
        overOnePercent: Math.abs(compared - legacy) > legacy * 0.01,
      });
    }
    console.log(
      JSON.stringify({
        crossDate: {
          publication: [...previous.values()].reduce((a, b) => a + b, 0),
          previousYards: previous.size,
          compared: verdict.vehicles,
          yards: differences.length,
          overOnePercent: differences.filter((row) => row.overOnePercent).length,
          largest: differences.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 4),
        },
      }),
    );
  }
  const count = origin;
  const repeated = await EdgeEffect.runPromise(runAutoRecyclerDay(run));
  if (origin !== count || !isDeepStrictEqual(repeated, verdict))
    throw Error("Run replay changed the closed verdict");
  return {
    vehicles: verdict.vehicles,
    duplicate: verdict.duplicates,
    rejected: verdict.rejected,
    excluded: verdict.excluded,
    eligible: verdict.eligible.length,
    preserved: verdict.preserved.length,
    distinctReadDescriptors: count,
    windows: windows.size,
    protectedVins: protectedVins / 2,
  };
}
console.log(JSON.stringify({ regroupedScopedCensus: await runComposite(null) }));
for (const mutation of ["owner", "terminal"]) {
  let refused = false;
  try {
    await runComposite(mutation);
  } catch (error) {
    refused = String(error).includes(
      mutation === "owner" ? "Contradictory Ario rank" : "Missing empty legacy receipt",
    );
  }
  if (!refused) throw Error("Source accepted a broken " + mutation + " receipt");
}
