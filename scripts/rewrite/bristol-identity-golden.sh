#!/usr/bin/env bash
set -euo pipefail
census=$(realpath -- "${1:?Pass the pinned Bristol connector output}")
history=$(realpath -- "${2:?Pass the verified publication history capture}")
checksum=${3:?Pass the expected history SHA-256}
output=$(realpath -m -- "${4:?Pass a new private output filename}")
repo=$(git rev-parse --show-toplevel)
revision=$(bun -e 'console.log((await Bun.file(process.argv[1]).json()).references.find(r => r.name === "junkyard-index").revision)' "$repo/references.lock.json")
cd "$repo/.reference/junkyard-index"
test "$(git rev-parse HEAD)" = "$revision"
git diff --quiet HEAD -- src/server/ingestion src/lib schema.ts
bun run - "$census" "$history" "$checksum" "$output" <<'JS'
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { canonicalizeVinVehicles } from "./src/server/ingestion/vin-canonicalization.ts";
import { VinDecode } from "./src/server/ingestion/vin-decode.ts";

const [census, history, checksum, output] = process.argv.slice(2);
const bytes = await Bun.file(history).bytes();
if (createHash("sha256").update(bytes).digest("hex") !== checksum)
  throw new Error("Publication history checksum differs.");
const { vehicles } = await Bun.file(census).json();
if (!vehicles.length || vehicles.some(v => v.source !== "alshned" || v.locationCode !== "bristol"))
  throw new Error("Expected a nonempty Bristol production connector census.");
const patterns = vehicles.map(v => VinDecode.identity(v.vin, v.year)?.key ?? null);
const wanted = new Set(patterns);
const db = new Database(":memory:");
db.exec("CREATE TABLE vin_decode_cache(pattern text primary key,data text,retry_after integer,updated_at integer not null)");
const insert = db.prepare("INSERT INTO vin_decode_cache VALUES(?,?,?,?)");
const decodes = [];
const versions = [];
for (const line of new TextDecoder().decode(bytes).trimEnd().split("\n")) {
  const {table,row} = JSON.parse(line);
  if (table === "index_schema" && row.index_name === "vehicles") versions.push(row.version);
  if (table !== "vin_decode_cache" || !wanted.has(row.pattern)) continue;
  insert.run(row.pattern, row.data === null ? null : JSON.stringify(row.data), row.retry_after, row.updated_at);
  decodes.push({pattern:row.pattern, data:row.data});
}
if (versions.length !== 1 || versions[0] < 12) throw new Error("Capture lacks the production VIN-identity marker.");
const normalized = await canonicalizeVinVehicles(drizzle(db), vehicles);
db.close();
const records = vehicles.map((input, i) => {
  const {make, model, sourceMake, sourceModel, trim, engine, locationName} = normalized[i];
  return {input, pattern:patterns[i], expected:{make,model,sourceMake,sourceModel,trim,engine,locationName}};
});
await writeFile(output, JSON.stringify({indexVersion:versions[0],decodes,records}) + "\n", {mode:0o600,flag:"wx"});
console.log("Captured", records.length, "production vehicle identities and", decodes.length, "matching cache rows.");
JS
