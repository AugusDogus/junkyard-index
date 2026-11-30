#!/usr/bin/env bash
set -euo pipefail
archive=$(realpath -- "${1:?Pass the Bristol archive directory}")
output=$(realpath -m -- "${2:?Pass a new private output filename}")
repo=$(git rev-parse --show-toplevel)
revision=$(bun -e 'const ref=(await Bun.file(process.argv[1]).json()).references.find(r => r.name === "junkyard-index"); console.log(ref.revision)' "$repo/references.lock.json")
cd "$repo/.reference/junkyard-index"
test "$(git rev-parse HEAD)" = "$revision"
git diff --quiet HEAD -- src/server/ingestion src/lib
bun run - "$archive" "$output" "${3:-}" "$repo" <<'JS'
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { streamAlshnedInventoryWithRequestGate } from "./src/server/ingestion/alshned-connector.ts";
import { AlshnedCursor } from "./src/server/ingestion/alshned-cursor.ts";

const [archive, output, fixture, repo] = process.argv.slice(2);
const paired = fixture
  ? await (await import(join(repo, "edge/apps/hosted/cloud/scripts/bristol-paired-archive.ts"))).openPairedArchive(archive, fixture, "vercel")
  : null;
const rows = await Bun.file(join(archive, "manifest.json")).json();
let ordinal = 0;
globalThis.fetch = async (url, options) => {
  const row = rows[ordinal++];
  if (options?.method !== "GET" || !row || row.url !== url || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.name))
    throw new Error("Pinned connector requested a document outside the archive.");
  if (paired) return paired.read(ordinal - 1, url, options);
  const bytes = await Bun.file(join(archive, "bodies", row.name + ".html")).arrayBuffer();
  if (bytes.byteLength !== row.bytes || createHash("sha256").update(new Uint8Array(bytes)).digest("hex") !== row.sha256)
    throw new Error("Bristol archive receipt failed integrity verification.");
  return new Response(bytes, { headers: { "content-type": "text/html" } });
};

const vehicles = [];
const yards = [];
let cursor = AlshnedCursor.initial;
while (true) {
  const before = ordinal;
  if (paired) {
    const resumedOrdinal = cursor.phase === "owner" ? 0 : 1 + cursor.pages.length + (cursor.donors?.length ?? 0) + (cursor.closing?.length ?? 0);
    if (resumedOrdinal !== ordinal) throw new Error("Vercel's persisted Bristol cursor lost its shared ordinal.");
  }
  const result = await Effect.runPromise(streamAlshnedInventoryWithRequestGate({
    startCursor: cursor,
    maxPages: 5,
    onBatch: batch => Effect.sync(() => vehicles.push(...batch)),
    onYards: batch => Effect.sync(() => yards.push(...batch)),
  }, request => request));
  cursor = AlshnedCursor.parse(JSON.parse(JSON.stringify(result.cursor)));
  if (ordinal <= before) throw new Error("Pinned connector stalled before closing the census.");
  if (result.status !== "complete") continue;
  if (ordinal !== rows.length) throw new Error("Bristol archive contains unused receipts.");
  paired?.complete();
  const expected = { vehicles, yards, observedVins: result.observedVins, accounting: result.accounting };
  await writeFile(output, JSON.stringify(expected) + "\n", {mode: 0o600, flag: "wx"});
  console.log("Recorded", ordinal, "documents,", vehicles.length, "vehicles and", yards.length, "yards.");
  break;
}
JS
