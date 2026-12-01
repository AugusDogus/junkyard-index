// Run on stdin in the clean, pinned legacy checkout so its imports and connector
// dependencies resolve there. Only URL/HTML records cross into the candidate.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { URGIIS_TENANTS } from "./src/server/ingestion/urgiis-configuration.ts";
import { streamUrgiisInventory } from "./src/server/ingestion/urgiis-connector.ts";
import { UrgiisCursor } from "./src/server/ingestion/urgiis-cursor.ts";
import { UrgiisReplayArchive } from "./src/server/ingestion/urgiis-replay-archive.ts";
import { urgiisCoverageProbe } from "./src/server/ingestion/urgiis-route-probe.ts";

globalThis.fetch = () => {
  throw new Error("Archived URG replay attempted network access");
};
const [output, code] = process.argv.slice(2);
const tenant = URGIIS_TENANTS.find((t) => t.code === code);
assert.ok(tenant);
const archive = await UrgiisReplayArchive.open(code);
assert.equal(archive.tenantCode, code);
const wire = await open(join(output, code + "-documents.jsonl"), "wx", 0o600);
const hash = createHash("sha256");
const vehicles = [],
  yards = [],
  observedVins = [],
  probes = [];
const accounting = {
  recordsProcessed: 0,
  recordsExcluded: 0,
  recordsRejected: 0,
  duplicateVehicles: 0,
};
let reads = 0,
  chunks = 0,
  consumed = 0;
const atlas = "https://eagleautopart.com/parts/VOLKSWAGEN/ATLAS/";
let atlasSeen = false;
try {
  let cursor = UrgiisCursor.initial([tenant]);
  while (cursor.phase !== "complete") {
    assert.ok(++chunks <= 2000, "Archived cursor failed to finish " + code);
    const before = reads;
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants: [tenant],
        startCursor: cursor,
        now: Date.UTC(2026, 10, 17),
        maxPages: 3,
        readPage: (url) =>
          Effect.promise(async () => {
            const retry = code === "eagle" && url === atlas && atlasSeen;
            const probe =
              code !== "eagle" || retry
                ? urgiisCoverageProbe(tenant, url)
                : undefined;
            let document = probe;
            if (!retry) {
              const original = await archive.next();
              assert.equal(
                original?.url,
                url,
                "Capture differs at " + code + " read " + reads,
              );
              consumed++;
              document ??= original;
            }
            assert.ok(document);
            if (code === "eagle" && url === atlas) atlasSeen = true;
            if (probe)
              probes.push({
                requested: url,
                url: probe.url,
                sha256: createHash("sha256").update(probe.html).digest("hex"),
              });
            const line =
              JSON.stringify({ url: document.url, html: document.html }) + "\n";
            hash.update(line);
            await wire.writeFile(line);
            reads++;
            return document.html;
          }),
        onBatch: (rows) => Effect.sync(() => vehicles.push(...rows)),
        onYards: (rows) => Effect.sync(() => yards.push(...rows)),
      }),
    );
    assert.deepEqual(result.errors, []);
    assert.ok(reads - before <= 3);
    for (const key of Object.keys(accounting))
      accounting[key] += result.accounting[key];
    observedVins.push(...result.observedVins);
    cursor = result.cursor;
  }
  assert.equal(await archive.next(), undefined);
  assert.equal(consumed, archive.responseCount);
  assert.equal(yards.length, 1);
  assert.ok(vehicles.length >= tenant.minimumInventory);
  assert.equal(new Set(vehicles.map((row) => row.vin)).size, vehicles.length);
  const receipt = JSON.stringify({
    code,
    documentsSha256: hash.digest("hex"),
    reads,
    chunks,
    probes,
    accounting,
    yard: yards[0],
    vehicles,
    observedVins,
  });
  await writeFile(join(output, code + "-expected.json"), receipt, {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    JSON.stringify({
      code,
      reads,
      chunks,
      probes: probes.length,
      accepted: vehicles.length,
      sha256: createHash("sha256").update(receipt).digest("hex"),
    }),
  );
} finally {
  archive.close();
  await wire.close();
}
