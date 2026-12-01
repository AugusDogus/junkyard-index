// Run only in the disposable synthetic legacy checkout created by the Boat runner.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { HOLLANDERSTORES_YARDS as yards } from "./src/server/ingestion/hollanderstores-yard-metadata.ts";

const [mode, out] = process.argv.slice(2);
const ingestion = "src/server/ingestion";
const fixtures = join(ingestion, "hollanderstores-test-fixtures");
const publishing = yards.reduce((a, b) => (a.minimum <= b.minimum ? a : b));
const published = Math.max(21, publishing.minimum);
const missingMakeRow = yards.findIndex((y) => y.code !== publishing.code && y.minimum > 1);
assert.equal(yards.length, 63);
assert.ok(missingMakeRow >= 0);

if (mode === "verify") {
  const receipt = JSON.parse(await readFile(join(out, "receipt.json"), "utf8"));
  const expected = JSON.parse(await readFile(join(out, "expected.json"), "utf8"));
  assert.deepEqual(expected.requests, { opening: 63, closing: 63, lookupBatches: 1, total: 127 });
  assert.equal(receipt.chunks, 16);
  assert.deepEqual(expected.acceptedYards, [publishing.code]);
  assert.equal(expected.count, published);
  assert.equal(expected.preserved.length, 62);
  assert.ok(expected.preserved.every((y) => /minimum/.test(y.reason)));
  assert.ok(expected.preserved.some((y) => /rejection ratio exceeds 10%/.test(y.reason)));
  console.log("Synthetic archive accepted", publishing.code, "with", published, "vehicles.");
  process.exit(0);
}
assert.equal(mode, "generate");
await mkdir(fixtures);

function vin(id) {
  const digits = "112345670123" + String(id).padStart(5, "0");
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
  const check = weights.reduce((sum, w, i) => sum + w * Number(digits.charAt(i)), 0) % 11;
  return digits.slice(0, 8) + (check === 10 ? "X" : String(check)) + digits.slice(9);
}
const receipts = [];
for (const phase of ["opening", "closing"]) {
  for (const [i, yard] of yards.entries()) {
    const size = yard.code === publishing.code ? published : 1;
    const cards = [];
    for (let j = 0; j < size; j++) {
      const id = 100 * (i + 1) + j;
      const identity = yard.code !== publishing.code && yard.minimum === 1 ? "BADVIN" : vin(id);
      const title = i === missingMakeRow ? " FOCUS" : "FORD FOCUS";
      cards.push(
        '<div class="individualPartHolder"><span>&#39;19 ' +
          title +
          "</span><li>VIN " +
          identity +
          "</li><li>Stock# SYN" +
          id +
          '</li><a href="/VehicleDealerShowParts/' +
          yard.tenant +
          "/" +
          id +
          '">parts</a></div>',
      );
    }
    const bytes = Buffer.from(
      '<html><body><a class="hpdcLogo">' +
        yard.logo +
        "</a><p>Showing " +
        size +
        " Vehicles in Inventory</p>" +
        cards.join("") +
        "<!--synthetic " +
        phase +
        "--></body></html>",
    );
    const file = yard.code + (phase === "opening" ? "" : "-closing") + ".html.gz";
    await writeFile(join(fixtures, file), gzipSync(bytes), { flag: "wx" });
    const time = Date.UTC(2026, 10, 17) + receipts.length * 2000;
    receipts.push({
      file,
      url: new URL("VehicleDealerSearch", yard.websiteUrl).href,
      method: "POST",
      body: "hdnChangeDisplay=card",
      status: 200,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      startedAt: new Date(time).toISOString(),
      completedAt: new Date(time + 1000).toISOString(),
    });
  }
}
await writeFile(join(fixtures, "manifest.json"), JSON.stringify(receipts), { flag: "wx" });
await writeFile(join(ingestion, "hollanderstores-vpic-seed.json"), "{}", { flag: "wx" });
await writeFile(
  join(fixtures, "index.ts"),
  "export const hollanderstoresExpected = " +
    JSON.stringify({ failedMakeVins: [vin(100 * (missingMakeRow + 1))] }) +
    ";\n",
  { flag: "wx" },
);
