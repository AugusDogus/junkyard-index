#!/usr/bin/env bash
set -euo pipefail
source_dir=$(realpath -- "${1:?Pass the private fresh qualification directory}")
output=$(realpath -- "${2:?Pass a private output directory}")
repo=$(git rev-parse --show-toplevel)
revision=$(jq -er '.references[] | select(.name=="junkyard-index") | .revision' "$repo/references.lock.json")
scratch=$(mktemp -d -- "$output/.urgiis-XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
for yard in lambert norbs; do
  for suffix in documents.jsonl expected.json; do
    test ! -e "$output/$yard-$suffix"
  done
done
cd "$repo/.reference/junkyard-index"
test "$(git rev-parse HEAD)" = "$revision"
git diff --quiet HEAD -- src/server/ingestion
bun run - "$source_dir" "$scratch" <<'JS'
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Effect } from "effect";
import { streamUrgiisInventory } from "./src/server/ingestion/urgiis-connector.ts";
import { URGIIS_TENANTS } from "./src/server/ingestion/urgiis-configuration.ts";
import { UrgiisCursor } from "./src/server/ingestion/urgiis-cursor.ts";
import { urgiisCoverageProbe } from "./src/server/ingestion/urgiis-route-probe.ts";
import { urgiisModelRoute } from "./src/server/ingestion/urgiis-model-route.ts";

globalThis.fetch = () => {
  throw new Error("The URG oracle reads saved documents only.");
};
const [sourceDir, output] = process.argv.slice(2);
const pins = {
  lambert: "d36987f8b9e7132f3ce892bcac79edef7bb68efd7162cb998ee37786b303d915",
  norbs: "423ae6f5860996dda1a55b42deb05451ba51847f80d3683f742ea737c2477773",
};
const probePin =
  "1ff1c239ceeeb44eb3c543caad566ea67042ffaa6b891ce31bdf269650297571";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
assert.equal(
  digest(
    await readFile(
      "src/server/ingestion/urgiis-test-fixtures/coverage-route-probes.json.br",
    ),
  ),
  probePin,
);

for (const [code, sha] of Object.entries(pins)) {
  const tenant = URGIIS_TENANTS.find((t) => t.code === code);
  assert.ok(tenant);
  const input = join(sourceDir, code + "-census.jsonl");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(input)) hash.update(bytes);
  assert.equal(hash.digest("hex"), sha, code);
  const graph = createReadStream(input, { encoding: "utf8" });
  const lines = createInterface({ input: graph, crlfDelay: Infinity });
  const entries = lines[Symbol.asyncIterator]();
  const wire = await open(join(output, code + "-documents.jsonl"), "wx", 0o600);
  const wireHash = createHash("sha256");
  const vehicles = [],
    yards = [],
    observedVins = [],
    corrections = [],
    warnings = [];
  const accounting = {
    recordsProcessed: 0,
    recordsExcluded: 0,
    recordsRejected: 0,
    duplicateVehicles: 0,
  };
  let reads = 0,
    chunks = 0;
  try {
    let cursor = UrgiisCursor.initial([tenant]);
    while (cursor.phase !== "complete") {
      assert.ok(++chunks < 1000);
      const previousReads = reads;
      const result = await Effect.runPromise(
        streamUrgiisInventory({
          tenants: [tenant],
          startCursor: cursor,
          now: Date.UTC(2026, 10, 17),
          maxPages: 3,
          readPage: (requested) =>
            Effect.promise(async () => {
              const { value, done } = await entries.next();
              assert.ok(!done, "Capture ended before " + requested);
              const recorded = JSON.parse(value);
              assert.equal(recorded.url, requested);
              const actual = new URL(requested);
              actual.pathname = urgiisModelRoute(
                actual.pathname,
                tenant,
              ).requestPath;
              const probe =
                actual.href !== requested
                  ? urgiisCoverageProbe(tenant, requested)
                  : undefined;
              if (probe) {
                assert.equal(probe.url, actual.href);
                corrections.push({
                  historical: requested,
                  recovered: probe.url,
                  sha256: digest(probe.html),
                });
              }
              const document = probe ?? recorded;
              const row =
                JSON.stringify({ url: document.url, html: document.html }) +
                "\n";
              wireHash.update(row);
              await wire.writeFile(row);
              reads++;
              return document.html;
            }),
          onBatch: (batch) => Effect.sync(() => vehicles.push(...batch)),
          onYards: (batch) => Effect.sync(() => yards.push(...batch)),
        }),
      );
      assert.deepEqual(result.errors, []);
      assert.ok(reads - previousReads <= 3);
      for (const key of Object.keys(accounting))
        accounting[key] += result.accounting[key];
      observedVins.push(...result.observedVins);
      warnings.push(...result.warnings);
      cursor = result.cursor;
    }
    assert.equal((await entries.next()).done, true);
    assert.equal(
      yards.length,
      1,
      "Pinned connector withheld this yard: " + warnings.join(" "),
    );
    assert.equal(vehicles.length, code === "lambert" ? 8985 : 8950);
    assert.equal(corrections.length, code === "lambert" ? 0 : 2);
    assert.equal(new Set(vehicles.map((v) => v.vin)).size, vehicles.length);
    const receipt = {
      code,
      originalSha256: sha,
      documentsSha256: wireHash.digest("hex"),
      reads,
      chunks,
      corrections,
      accounting,
      yard: yards[0],
      vehicles,
      observedVins,
    };
    await writeFile(
      join(output, code + "-expected.json"),
      JSON.stringify(receipt),
      { mode: 0o600, flag: "wx" },
    );
    console.log(
      JSON.stringify({
        code,
        reads,
        chunks,
        corrections: corrections.length,
        accounting,
        vehicles: vehicles.length,
        observedVins: observedVins.length,
      }),
    );
  } finally {
    lines.close();
    graph.destroy();
    await wire.close();
  }
}
JS
for file in "$scratch"/*; do
  ln -- "$file" "$output/"
done
