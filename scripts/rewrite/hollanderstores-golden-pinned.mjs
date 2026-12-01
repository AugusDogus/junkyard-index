// Run as stdin from the pinned checkout so Effect and all connector imports
// resolve to the same versions as the production implementation.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { setSystemTime } from "bun:test";
import { Effect } from "effect";
import { HOLLANDERSTORES_YARDS } from "./src/server/ingestion/hollanderstores-yard-metadata.ts";

const [repo, out, mode, revision] = process.argv.slice(2);
const { describeArchive, requireArchive, rosterBytes } = await import(
  pathToFileURL(join(repo, "scripts/rewrite/hollanderstores-golden-archive.mjs"))
);
const fixtureRoot = join(process.cwd(), "src/server/ingestion/hollanderstores-test-fixtures");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const save = async (name, value) => {
  const json = JSON.stringify(value) + "\n";
  await writeFile(join(out, name), json, { flag: "wx", mode: 0o600 });
  return sha(json);
};
const manifest = await describeArchive(fixtureRoot, HOLLANDERSTORES_YARDS, revision);
const manifestHash = await save("manifest.json", manifest);
const missing = manifest.yards.filter((y) => !y.opening || !y.closing).map((y) => y.code);
console.log(
  JSON.stringify({
    yards: manifest.yards.length,
    paired: manifest.yards.length - missing.length,
    missing,
    closingFileFetchedFirst: manifest.yards
      .filter((y) => y.chronology === "closing-file-fetched-first")
      .map((y) => y.code),
  }),
);
if (mode === "inventory") process.exit(0);
requireArchive(manifest);
const { fetchHollanderstoresPage, hollanderstoresSeed } =
  await import("./src/server/ingestion/hollanderstores-client.ts");
const { streamHollanderstoresInventory } =
  await import("./src/server/ingestion/hollanderstores-connector.ts");
const { HollanderstoresCursor } = await import("./src/server/ingestion/hollanderstores-cursor.ts");
const { hollanderstoresVin } = await import("./src/server/ingestion/hollanderstores-vin.ts");
const { hollanderstoresSnapshot } =
  await import("./src/server/ingestion/hollanderstores-snapshot.ts");
const { parseHollanderstoresRoster } =
  await import("./src/server/ingestion/hollanderstores-parser.ts");
const { hollanderstoresCensusError } =
  await import("./src/server/ingestion/hollanderstores-census.ts");
const { hollanderstoresExpected } =
  await import("./src/server/ingestion/hollanderstores-test-fixtures/index.ts");
assert.equal(manifest.yards.length, 63);
const runClock = "2026-11-17T12:00:00Z";
setSystemTime(new Date(runClock));

const knownMisses = new Set(hollanderstoresExpected.failedMakeVins);
const drifted = new Set();
const makes = Object.create(null);
const lookupSteps = Object.create(null);
const vehicles = [],
  yards = [];
const requests = { opening: 0, closing: 0, lookupBatches: 0, total: 0 };
let cursor = HollanderstoresCursor.initial(null);
let complete = null,
  yardEmissions = 0,
  vehicleEmissions = 0,
  chunks = 0;
let pending = null;
globalThis.fetch = async (url, init) => {
  if (
    !pending ||
    String(url) !== pending.url ||
    init?.method !== "POST" ||
    init?.redirect !== "manual" ||
    String(init.body) !== "hdnChangeDisplay=card"
  )
    throw new Error("Pinned connector requested a document outside the private archive.");
  const raw = pending.raw;
  pending = null;
  return new Response(raw, { headers: { "content-type": "text/html" } });
};
const started = performance.now();
while (cursor.phase !== "complete") {
  if (++chunks > 625 || performance.now() - started > 2 * 60 * 60 * 1000)
    throw new Error("Golden exceeded the pinned census bounds.");
  const before = cursor.requests;
  const result = await Effect.runPromise(
    streamHollanderstoresInventory({
      startCursor: cursor,
      maxPages: 8,
      readPage: (yard, page) =>
        Effect.gen(function* () {
          const ordinal = requests.opening + requests.closing;
          const phase = ordinal < manifest.yards.length ? "opening" : "closing";
          const entry = manifest.yards[ordinal % manifest.yards.length];
          if (page !== 1 || entry.code !== yard.code || ordinal >= manifest.yards.length * 2)
            throw new Error("Pinned connector changed the ordered card census.");
          const raw = yield* Effect.promise(() =>
            rosterBytes(fixtureRoot, yard.code, entry[phase]),
          );
          pending = { url: entry.url, raw };
          const received = yield* fetchHollanderstoresPage(yard, (request) => request, page);
          if (pending !== null) throw new Error("Recorded Hollander request was not consumed.");
          if (phase === "closing") {
            const opening = cursor.pages.find((p) => p.yard === yard.code);
            assert.ok(opening, "Opening census must precede closing.");
            if (
              hollanderstoresCensusError(opening, parseHollanderstoresRoster(received, yard, page))
            )
              drifted.add(yard.code);
          }
          requests[phase]++;
          return received;
        }),
      decodeBatch: (vins) =>
        Effect.sync(() => {
          assert.ok(vins.length > 0 && vins.length <= 50);
          requests.lookupBatches++;
          const values = Object.create(null);
          for (const vin of vins) {
            if (!Object.hasOwn(hollanderstoresSeed, vin) && !knownMisses.has(vin))
              throw new Error(
                "Missing an audited make or explicit negative decode in the archived qualification.",
              );
            values[vin] = hollanderstoresSeed[vin] ?? null;
            makes[vin] = values[vin];
          }
          const key = sha(vins.join(";"));
          assert.ok(
            !Object.hasOwn(lookupSteps, key),
            "Repeated ordered decode batch.",
          );
          lookupSteps[key] = {
            fromSeed: vins.every((vin) =>
              Object.hasOwn(hollanderstoresSeed, vin),
            ),
            values: vins.map((vin) => values[vin]),
          };
          return values;
        }),
      onBatch: (batch) =>
        Effect.sync(() => {
          vehicleEmissions++;
          for (const row of batch) vehicles.push(row);
        }),
      onYards: (batch) =>
        Effect.sync(() => {
          yardEmissions++;
          yards.push(...batch);
        }),
    }),
  );
  if (result.errors.length || result.status === "failed")
    throw new Error(
      "The pinned connector rejected the source. Its previous inventory remains authoritative.",
    );
  assert.equal(result.cursor.requests - before, result.pagesProcessed);
  assert.ok(result.pagesProcessed <= 8);
  if (result.status === "paused")
    assert.ok(!vehicleEmissions && !yardEmissions && result.pagesProcessed > 0);
  cursor = HollanderstoresCursor.fromWire(HollanderstoresCursor.serialize(result.cursor));
  if (result.status === "complete") complete = result;
}
assert.ok(complete && vehicleEmissions === 1 && yardEmissions === 1);
assert.deepEqual(yards, HOLLANDERSTORES_YARDS);
for (const page of cursor.pages) {
  for (const row of page.rows) {
    const vin = row.make ? hollanderstoresVin(row.vin) : null;
    if (vin && Object.hasOwn(hollanderstoresSeed, vin)) makes[vin] = hollanderstoresSeed[vin];
  }
}
const snap = hollanderstoresSnapshot(cursor.pages, makes, null, drifted);
assert.ok(
  !snap.errors.length &&
    snap.vehicles.length === vehicles.length &&
    complete.count === vehicles.length,
);
assert.deepEqual(snap.accounting, complete.accounting);
const preserved = cursor.preserved ?? [];
const kept = new Set(preserved.map((y) => y.code));
requests.total = requests.opening + requests.closing + requests.lookupBatches;
assert.equal(requests.total, cursor.requests);
const expected = {
  year: 2026,
  previousAcceptedCount: null,
  vehicles,
  yards,
  count: complete.count,
  acceptedYards: yards.filter((y) => !kept.has(y.code)).map((y) => y.code),
  preserved,
  perYard: snap.perYard,
  accounting: complete.accounting,
  observedVins: complete.observedVins,
  warnings: complete.warnings,
  requests,
};
const makesHash = await save("makes.json", makes);
const expectedHash = await save("expected.json", expected);
await save("receipt.json", {
  revision,
  manifest: manifestHash,
  makes: makesHash,
  lookupSteps: await save("lookupSteps.json", lookupSteps),
  expected: expectedHash,
  chunks,
  runClock,
  previousAcceptedCount: null,
  scopedBaseline: 0,
  rosters: "independent named card captures across qualification cohorts",
  lookups: "pinned positive seed and frozen qualification negative decodes",
});
console.log(
  JSON.stringify({
    accepted: vehicles.length,
    yards: expected.acceptedYards.length,
    preserved: preserved.length,
    observedVins: expected.observedVins.length,
    accounting: expected.accounting,
    requests,
    chunks,
    expectedSha256: expectedHash,
  }),
);
