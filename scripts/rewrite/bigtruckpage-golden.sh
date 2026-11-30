#!/usr/bin/env bash
set -euo pipefail
archive=$(realpath -- "${1:?Pass the private coverage archive}")
output=$(realpath -m -- "${2:?Pass a new private output filename}")
repo=$(git rev-parse --show-toplevel)
revision=$(bun -e 'console.log((await Bun.file(process.argv[1]).json()).references.find(r=>r.name==="junkyard-index").revision)' "$repo/references.lock.json")
cd "$repo/.reference/junkyard-index"
test "$(git rev-parse HEAD)" = "$revision"
git diff --quiet HEAD -- src/server/ingestion src/lib
bun --no-env-file run - "$archive" "$output" "$revision" <<'JS'
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { streamBigtruckpageInventoryWithRequestGate } from "./src/server/ingestion/bigtruckpage-connector.ts";
import { BigtruckpageCursorSchema } from "./src/server/ingestion/bigtruckpage-cursor.ts";
import { normalizeCanonicalMake } from "./src/server/ingestion/normalization.ts";

const [archive, output, revision] = process.argv.slice(2);
const base = join(archive, "parallel-il-mo-ks/mo-specialty-rv56");
const files = [
  "native05",
  "native15",
  "native16",
  "native17",
  "native19",
  "native20",
  "native21",
];
let ordinal = 0;
globalThis.fetch = Object.assign(
  async (url, init) => {
    const name = files[ordinal++];
    if (!name || init?.method !== "GET" || init.redirect !== "manual")
      throw new Error("Unexpected BigTruckPage archive request.");
    const path = join(base, name);
    const receipt = await Bun.file(path + ".receipt.json").json();
    const body = await Bun.file(path + ".body").bytes();
    if (
      receipt.url !== url ||
      receipt.finalUrl !== url ||
      receipt.redirectUrl !== null ||
      receipt.method !== "GET" ||
      receipt.status !== 200 ||
      receipt.curlExitCode !== 0 ||
      receipt.runnerError !== null ||
      !receipt.httpResponseReceived ||
      !receipt.bodyComplete ||
      receipt.bytes !== body.length ||
      createHash("sha256").update(body).digest("hex") !== receipt.sha256
    )
      throw new Error("Unverified BigTruckPage native response.");
    const headers = new Headers();
    for (const line of (await Bun.file(path + ".headers").text())
      .trimEnd()
      .split(/\r?\n/)
      .slice(1)) {
      const at = line.indexOf(":");
      if (at > 0) headers.append(line.slice(0, at), line.slice(at + 1).trim());
    }
    const response = new Response(body, { headers });
    Object.defineProperty(response, "url", { value: url });
    return response;
  },
  {
    preconnect: () => {
      throw new Error("Offline BigTruckPage replay refused preconnect.");
    },
  },
);
const reference = await Bun.file(
  join(archive, "parent-bigtruckpage-independent01/inputs/oracle.json"),
).json();
const canonicalMakes = reference.records.map((r) => ({
  listing: r.nativeListingId,
  native: r.make,
  canonical: normalizeCanonicalMake(r.make),
}));
const vehicles = [],
  observedVins = [],
  chunks = [];
let yards = [],
  cursor;
const accounting = {
  recordsProcessed: 0,
  recordsExcluded: 0,
  recordsRejected: 0,
  duplicateVehicles: 0,
};
while (true) {
  const before = ordinal;
  const result = await Effect.runPromise(
    streamBigtruckpageInventoryWithRequestGate(
      {
        startCursor: cursor,
        maxPages: 2,
        onBatch: (batch) => Effect.sync(() => vehicles.push(...batch)),
        onYards: (batch) =>
          Effect.sync(() => {
            yards = batch;
          }),
      },
      (request) => request,
    ),
  );
  cursor = BigtruckpageCursorSchema.parse(
    JSON.parse(JSON.stringify(result.cursor)),
  );
  if (ordinal <= before)
    throw new Error("BigTruckPage connector stalled before closure.");
  chunks.push({
    status: result.status,
    phase: cursor.phase,
    documents: ordinal - before,
  });
  observedVins.push(...result.observedVins);
  for (const key of Object.keys(accounting))
    accounting[key] += result.accounting[key];
  if (result.status === "complete") break;
}
if (ordinal !== files.length)
  throw new Error("Pinned connector left unused BigTruckPage receipts.");
await writeFile(
  output,
  JSON.stringify({
    revision,
    vehicles,
    yards,
    observedVins: observedVins.sort(),
    accounting,
    chunks,
    canonicalMakes,
  }) + "\n",
  { flag: "wx", mode: 0o600 },
);
console.log(
  "Replayed",
  ordinal,
  "native BigTruckPage responses in",
  chunks.length,
  "chunks for",
  vehicles.length,
  "vehicles.",
);
JS
