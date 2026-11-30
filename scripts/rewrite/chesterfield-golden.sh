#!/usr/bin/env bash
set -euo pipefail
archive=$(realpath -- "${1:?Pass the prepared Chesterfield archive directory}")
repo=$(git rev-parse --show-toplevel)
revision=$(bun -e 'const ref=(await Bun.file(process.argv[1]).json()).references.find(r => r.name === "junkyard-index"); console.log(ref.revision)' "$repo/references.lock.json")
cd "$repo/.reference/junkyard-index"
test "$(git rev-parse HEAD)" = "$revision"
git diff --quiet HEAD -- src/server/ingestion
bun run - "$archive" <<'JS'
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { streamChesterfieldInventoryWithRequestGate } from "./src/server/ingestion/chesterfield-connector.ts";
import { chesterfieldPhotoIdentity } from "./src/server/ingestion/chesterfield-photo.ts";
import { DonorPhoto } from "./src/server/ingestion/donor-photo.ts";
import {
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
} from "./src/server/ingestion/durable-cursor.ts";

const archive = process.argv[2];
const manifest = await Bun.file(join(archive, "manifest.json")).json();
const remembered = new Map();
const verifiedPhotos = new Map();
const valid = (h) => /^[a-f0-9]{64}$/.test(h);
const store = {
  async findByUrl(url) {
    return remembered.get(url) ?? null;
  },
  async rememberUrl(url, hash) {
    remembered.set(url, hash);
  },
  async load(hash) {
    if (!valid(hash)) throw new Error("Invalid recorded photo digest.");
    const bytes = await readFile(join(archive, "photo", hash));
    if (verifiedPhotos.has(hash)) {
      assert.equal(createHash("sha256").update(bytes).digest("hex"), hash);
      return { bytes, hash, mime: verifiedPhotos.get(hash) };
    }
    const result = await DonorPhoto.parse(bytes);
    assert.equal(result.hash, hash);
    verifiedPhotos.set(hash, result.mime);
    return result;
  },
  async save(bytes) {
    const hash = createHash("sha256").update(bytes).digest("hex");
    const readback = await store.load(hash);
    assert.deepEqual(readback.bytes, Buffer.from(bytes));
    return hash;
  },
};
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin === "https://api.yardsmartapp.com") {
    const id = chesterfieldPhotoIdentity(url.href);
    const photo = await store.load(manifest.photos[id]);
    return new Response(photo.bytes, {
      headers: { "content-type": photo.mime },
    });
  }
  if (
    url.origin !== "https://chesterfieldauto.com" ||
    url.pathname !== "/search-our-inventory-by-location"
  )
    throw new Error("Unrecorded destination.");
  const make = url.searchParams.get("SelectedMake.Id");
  const row =
    init?.method === "POST"
      ? manifest.pages[
          make +
            "/" +
            new URLSearchParams(String(init.body)).get("BasicSearch.ModelId")
        ]
      : manifest.opening[make];
  if (!row || !valid(row.sha256) || row.bytes < 1 || row.bytes > 8_000_000)
    throw new Error("Missing native query receipt.");
  const bytes = gunzipSync(
    await readFile(join(archive, "native", row.sha256 + ".html.gz")),
    { maxOutputLength: row.bytes },
  );
  assert.equal(bytes.length, row.bytes);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), row.sha256);
  return new Response(bytes, { headers: { "content-type": "text/html" } });
};
let cursor = parseDurableSourceCursor(
  "chesterfield",
  await Bun.file(join(archive, "cursor.json")).text(),
);
const vehicles = [];
let processed = 0,
  rejected = 0,
  duplicates = 0;
for (let chunk = 0; chunk <= 10_000; chunk++) {
  const previous = serializeDurableSourceCursor(cursor);
  const result = await Effect.runPromise(
    streamChesterfieldInventoryWithRequestGate(
      {
        startCursor: cursor,
        maxPages: 16,
        photoStore: store,
        appUrl: manifest.catalog.appOrigin,
        onBatch: (rows) =>
          Effect.sync(() => {
            vehicles.push(...rows);
          }),
      },
      (work) => work,
    ),
  );
  const wire = serializeDurableSourceCursor(result.cursor);
  assert.notEqual(wire, previous);
  cursor = parseDurableSourceCursor("chesterfield", wire);
  processed += result.accounting?.recordsProcessed ?? 0;
  rejected += result.accounting?.recordsRejected ?? 0;
  duplicates += result.accounting?.duplicateVehicles ?? 0;
  if (result.status === "complete") break;
}
assert.equal(cursor.phase, "complete");
assert.equal(new Set(vehicles.map((v) => v.vin)).size, vehicles.length);
assert.deepEqual(
  [vehicles.length, verifiedPhotos.size, processed, rejected, duplicates],
  [2237, 2226, 2269, 7, 25],
);
await writeFile(join(archive, "expected.json"), JSON.stringify(vehicles), {
  flag: "wx",
  mode: 0o600,
});
console.log(
  "Recorded",
  vehicles.length,
  "vehicles and verified",
  verifiedPhotos.size,
  "original photos.",
);
JS
