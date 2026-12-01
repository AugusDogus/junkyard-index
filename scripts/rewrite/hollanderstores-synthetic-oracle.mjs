// Run with Bun. Arguments are the pinned source checkout and candidate edge/.
// Inputs are generated here, including each VIN and lookup. No live transport.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setSystemTime } from "bun:test";

const [legacy, edge] = process.argv.slice(2);
assert(legacy && edge, "Pass the pinned source directory and candidate edge directory.");
const load = (root, path) => import(pathToFileURL(resolve(root, path)).href);
const original = (file) => load(legacy, "src/server/ingestion/" + file + ".ts");
const candidate = (file) => load(edge, "packages/crawlers/src/hollanderstores/" + file + ".ts");
const { HOLLANDERSTORES_YARDS: yards } = await original("hollanderstores-yard-metadata");
const { parseHollanderstoresPage } = await original("hollanderstores-parser");
const { hollanderstoresCensusError } = await original("hollanderstores-census");
const { hollanderstoresSnapshot, hollanderstoresPreservedReason } = await original(
  "hollanderstores-snapshot",
);
const { hollanderstoresVin } = await original("hollanderstores-vin");
const { HOLLANDER_YARDS } = await candidate("yards");
const { collectHollanderPage } = await candidate("census-page");
const { hollanderCensus } = await candidate("census");
const { Effect } = await import(Bun.resolveSync("effect", resolve(edge, "packages/crawlers")));

setSystemTime(new Date("2026-11-17T12:00:00Z"));
globalThis.fetch = () => {
  throw new Error("Unexpected network request from synthetic oracle");
};
assert.equal(yards.length, 63);
assert.deepEqual(HOLLANDER_YARDS, yards);
const sizes = yards.map((yard) => Math.max(80, yard.minimum + 32));
const offsets = [];
let allocated = 0;
for (const size of sizes) {
  offsets.push(allocated);
  allocated += size;
}

function vin(id) {
  const prefix = "112345670123" + String(id).padStart(5, "0");
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
  const mod = weights.reduce((n, w, i) => n + w * Number(prefix.charAt(i)), 0) % 11;
  return prefix.slice(0, 8) + (mod === 10 ? "X" : String(mod)) + prefix.slice(9);
}

function native(yardIndex, closing, mixed) {
  const details = yards[yardIndex];
  const size = sizes[yardIndex];
  const html = [
    '<html><body><a class="hpdcLogo">' +
      details.logo +
      "</a><p>Showing " +
      size +
      " Vehicles in Inventory</p>",
  ];
  for (let i = 0; i < size; i++) {
    const id = offsets[yardIndex] + i;
    let identity = vin(id);
    let title = "FORD FOCUS";
    let stock = "SYN" + id;
    const photo =
      i % 2 === 0
        ? "https://d1vnbry5hm94g5.cloudfront.net/A/2/3/4/" + id + "-T.jpg"
        : "https://synthetic.invalid/photo";
    if (i === 0) title = "ALFA-ROMEO GIULIA";
    if (i === 1) title = "LAND ROVER RANGE ROVER";
    if (i === 2) title = " FUSION"; // Blank native make has an explicit decode miss.
    if (yardIndex === 0) {
      if (i === 3) title = "UNREGISTEREDMAKE UNKNOWN";
      if (i === 4) stock = "unknown";
      if (i === 5 || i === 6) identity = vin(96000); // Same VIN, different donor destinations.
      if (i === 7) identity = vin(96001); // Also held by the drifting yard.
      if (i === 8) identity = "BADVIN";
    }
    if (yardIndex === 1 && i === 7) identity = vin(96001);
    if (mixed && yardIndex === 1 && closing && i === 0) stock = "CLOSING-CHANGED";
    if (mixed && yardIndex === 2 && i % 5 === 0) identity = "BADVIN";
    html.push(
      '<div class="individualPartHolder"><span>&#39;19 ' +
        title +
        "</span><li>VIN " +
        identity +
        "</li><li>Stock# " +
        stock +
        '</li><a href="/VehicleDealerShowParts/' +
        details.tenant +
        "/" +
        (id + 1) +
        '">parts</a><img src="' +
        photo +
        '"></div>',
    );
  }
  html.push("</body></html>");
  return html.join("");
}

for (const mixed of [false, true]) {
  const bodies = yards.map((_, i) => ({
    opening: native(i, false, mixed),
    closing: native(i, true, mixed),
  }));
  const refs = { opening: [], closing: [] };
  const drift = new Map();
  const missing = new Set();
  for (const [i, yard] of yards.entries()) {
    for (const phase of ["opening", "closing"])
      refs[phase].push(parseHollanderstoresPage(bodies[i][phase], i));
    const reason = hollanderstoresCensusError(refs.opening[i], refs.closing[i]);
    if (reason) drift.set(yard.code, hollanderstoresPreservedReason(reason));
    for (const row of refs.opening[i].rows) {
      const valid = hollanderstoresVin(row.vin);
      if (valid && !row.make?.trim()) missing.add(valid);
    }
  }
  const emptySeed = {};
  const lookups = { ...emptySeed, ...Object.fromEntries([...missing].map((id) => [id, null])) };
  const snapshot = hollanderstoresSnapshot(refs.opening, lookups, null, new Set(drift.keys()));
  assert.deepEqual(snapshot.errors, []);
  for (const item of snapshot.rejectedYards) drift.set(item.code, item.reason);
  const expectedPreserved = yards.flatMap(({ code }) =>
    drift.has(code) ? [{ code, reason: drift.get(code) }] : [],
  );
  assert.deepEqual(
    expectedPreserved.map((x) => x.code),
    mixed ? [yards[1].code, yards[2].code] : [],
  );
  if (mixed) {
    assert.match(expectedPreserved[0].reason, /surviving vehicle fields or order/);
    assert.match(expectedPreserved[1].reason, /rejection ratio exceeds 10%/);
  }
  const liveScope = [];
  const staged = [];
  let emitted = 0,
    rowsCompared = 0;
  const read = async (phase, yard) => {
    const index = yards.findIndex((y) => y.code === yard.code);
    const parsed = await Effect.runPromise(
      collectHollanderPage(yard, async (n) => {
        assert.equal(n, 1);
        return bodies[index][phase];
      }),
    );
    assert.deepEqual(parsed, refs[phase][index], phase + " parsed roster differs at " + yard.code);
    rowsCompared += parsed.rows.length;
    return parsed;
  };
  const result = await Effect.runPromise(
    hollanderCensus({
      nowYear: 2026,
      previousAcceptedCount: null,
      previousLiveCount: async (scope) => {
        liveScope.push(...scope);
        return 0;
      },
      readOpening: (yard) => read("opening", yard),
      readClosing: (yard) => read("closing", yard),
      decodedMake: (id) => lookups[id],
      stageYard: async (stage) => {
        staged.push(stage.code);
        for (const veh of stage.vehicles)
          assert.deepEqual(
            veh,
            snapshot.vehicles[emitted++],
            "ordered publication differs at " + stage.code,
          );
      },
    }),
  );
  const accepted = yards.map((y) => y.code).filter((code) => !drift.has(code));
  assert.deepEqual(result.acceptedYards, accepted);
  assert.deepEqual(staged, accepted);
  assert.deepEqual(liveScope, accepted);
  assert.equal(emitted, snapshot.vehicles.length);
  assert.equal(result.count, snapshot.vehicles.length);
  assert.deepEqual(result.preserved, expectedPreserved);
  for (const key of ["observedVins", "warnings", "accounting", "perYard"])
    assert.deepEqual(result[key], snapshot[key], key);
  const lookupBatches = Math.ceil(missing.size / 50);
  assert.deepEqual(result.requests, {
    opening: 63,
    closing: 63,
    lookupBatches,
    total: 126 + lookupBatches,
  });
  const hash = createHash("sha256");
  for (const v of snapshot.vehicles) hash.update(JSON.stringify(v) + "\n");
  hash.update(
    JSON.stringify([
      yards,
      expectedPreserved,
      snapshot.observedVins,
      snapshot.warnings,
      snapshot.accounting,
      snapshot.perYard,
    ]),
  );
  console.log(
    JSON.stringify({
      scenario: mixed ? "mixed" : "all-accepted",
      configured: yards.length,
      acceptedYards: accepted.length,
      preserved: expectedPreserved.map((x) => x.code),
      vehicles: result.count,
      fields: snapshot.vehicles.reduce((n, v) => n + Object.keys(v).length, 0),
      warnings: result.warnings.length,
      protectedVins: result.observedVins.length,
      rowsCompared,
      accounting: result.accounting,
      requests: result.requests,
      publicationSha256: hash.digest("hex"),
      unexplainedDifferences: 0,
    }),
  );
}
