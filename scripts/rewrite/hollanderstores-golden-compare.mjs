// Run as stdin from edge/packages/crawlers to use the candidate's Effect version.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Effect } from "effect";
import { hollanderCensus } from "./src/hollanderstores/census.ts";
import { collectHollanderPage } from "./src/hollanderstores/census-page.ts";
import { HOLLANDER_YARDS } from "./src/hollanderstores/yards.ts";

const [repo, dir, revision, mode = "compare"] = process.argv.slice(2);
const root = join(
  repo,
  ".reference/junkyard-index/src/server/ingestion/hollanderstores-test-fixtures",
);
const { describeArchive, requireArchive, rosterBytes } = await import(
  pathToFileURL(join(repo, "scripts/rewrite/hollanderstores-golden-archive.mjs"))
);
globalThis.fetch = () => {
  throw new Error("The Hollander archive judge has no external transport.");
};
const receipt = JSON.parse(await readFile(join(dir, "receipt.json"), "utf8"));
function same(got, want, label) {
  if (!isDeepStrictEqual(got, want))
    throw new Error(
      "Hollander golden mismatch at " +
        label +
        ". Inspect the owner-local expected and source captures.",
    );
}
same(receipt.revision, revision, "pinned revision");
async function verified(name) {
  const bytes = await readFile(join(dir, name + ".json"));
  same(createHash("sha256").update(bytes).digest("hex"), receipt[name], name + " digest");
  return JSON.parse(bytes.toString("utf8"));
}
const manifest = await verified("manifest");
requireArchive(manifest);
same(manifest, await describeArchive(root, HOLLANDER_YARDS, revision), "source receipt inventory");
const expected = await verified("expected");
const makes = await verified("makes");
same(HOLLANDER_YARDS, expected.yards, "all physical yard fields");
const reads = { opening: new Map(), closing: new Map() };
const entries = new Map(manifest.yards.map((y) => [y.code, y]));
const read = (phase, yard) =>
  Effect.runPromise(
    collectHollanderPage(yard, async (page) => {
      const n = (reads[phase].get(yard.code) ?? 0) + 1;
      if (page !== 1 || n > (phase === "opening" ? 2 : 1))
        throw new Error("Unexpected " + phase + " archive page for " + yard.code);
      reads[phase].set(yard.code, n);
      const bytes = await rosterBytes(root, yard.code, entries.get(yard.code)?.[phase]);
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }),
  );
let emitted = 0;
const staged = [];
// The fixture receipts cover separate historic capture cohorts. This namespace
// is confined to the local archive and never constitutes an ordinary day pointer.
const publicationRun = mode === "publisher" ? {
  source: "hollanderstores",
  day: "2026-11-17",
  runId: randomUUID(),
  checkpointSha256: receipt.expected,
  nativeReceipt: receipt.manifest,
  manifestSha256: receipt.lookupSteps,
} : null;
const out = join(dir, "publisher");
const archive = {
  async read(key, limit) {
    const file = Bun.file(join(out, key));
    same(file.size <= limit, true, "staged part limit");
    return file.bytes();
  },
  async putIfAbsent(key, bytes) {
    const path = join(out, key);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  },
};
let publication;
let loadPart;
if (publicationRun) {
  if (!process.env.HOLLANDER_STRICKER_CONTAINER_ID)
    throw Error("Publisher rehearsal requires the measured Basic parser container for both phases.");
  await mkdir(out, { mode: 0o700 });
  const { hollanderPublication, readHollanderPart } = await import(pathToFileURL(
    join(repo, "edge/apps/hosted/cloud/src/hollander/publication.ts"),
  ));
  publication = hollanderPublication(publicationRun, archive);
  loadPart = (ordinal, sha) => readHollanderPart(publicationRun, archive, ordinal, sha);
}

const stageYard = async (batch) => {
  staged.push(batch.code);
  for (const row of batch.vehicles) {
    const pinned = expected.vehicles[emitted];
    const label = "ordered vehicle " + emitted + " (yard " + batch.code + ")";
    if (!isDeepStrictEqual(row, pinned)) {
      if (!pinned) throw new Error("Unexpected extra Hollander " + label);
      const fields = new Set([...Object.keys(row), ...Object.keys(pinned)]);
      const differing = [...fields].filter(
        (key) =>
          Object.hasOwn(row, key) !== Object.hasOwn(pinned, key) ||
          !isDeepStrictEqual(row[key], pinned[key]),
      );
      throw new Error(
        "Hollander golden mismatch at " +
          label +
          ", fields " +
          differing.join(", "),
      );
    }
    emitted++;
  }
  await publication?.stageYard(batch);
};
let result, observer;
if (mode === "source" || mode === "publisher") {
  const { runHollanderSource } =
    await import("./src/hollanderstores/source.ts");
  const { observeHollanderSource } = await import(
    pathToFileURL(
      join(repo, "scripts/rewrite/hollanderstores-source-replay.mjs"),
    )
  );
  ({ result, observer } = await observeHollanderSource({
    strickerContainer: process.env.HOLLANDER_STRICKER_CONTAINER_ID,
    run: (args) => Effect.runPromise(runHollanderSource(args)),
    root,
    entries,
    stageYard,
    pinnedBatches: await verified("lookupSteps"),
    year: expected.year,
  }));
} else {
  result = await Effect.runPromise(
    hollanderCensus({
      nowYear: 2026,
      previousAcceptedCount: null,
      previousLiveCount: async () => 0,
      readOpening: (yard) => read("opening", yard),
      readClosing: (yard) => read("closing", yard),
      decodedMake: (vin) =>
        Object.hasOwn(makes, vin) ? makes[vin] : undefined,
      stageYard,
    }),
  );
}
same(staged, expected.acceptedYards, "staged yard order");
same(emitted, expected.vehicles.length, "staged vehicle count");
for (const field of [
  "count",
  "acceptedYards",
  "preserved",
  "observedVins",
  "warnings",
  "accounting",
  "perYard",
  "requests",
])
  same(result[field], expected[field], field);
if (mode === "compare") for (const yard of manifest.yards) {
  same(reads.opening.get(yard.code), 2, yard.code + " opening archive reads");
  same(reads.closing.get(yard.code), 1, yard.code + " closing archive reads");
}
let publisher;
if (publication && loadPart) {
  const plan = await publication.close(result, Date.parse(receipt.runClock), receipt.scopedBaseline);
  const vehicles = [];
  for (const [ordinal, sha] of plan.parts.entries())
    vehicles.push(...(await loadPart(ordinal, sha)).vehicles);
  same(vehicles.length, expected.count, "staged publisher row count");
  const metadata = new Map(expected.vehicles.map(({ vin, ...row }) => [
    vin, Object.fromEntries(Object.entries(row).sort()),
  ]));
  for (const { vin, ...row } of vehicles) {
    same(Object.fromEntries(Object.entries(row).sort()), metadata.get(vin), "publisher row readback");
    metadata.delete(vin);
  }
  same(metadata.size, 0, "publisher membership closure");
  same(plan.yards.length, HOLLANDER_YARDS.length, "publisher disposition coverage");
  same(plan.expected.unique, expected.count, "publisher distinct acceptance");
  publisher = { parts: plan.parts.length, yards: plan.yards.length, verifiedRows: vehicles.length };
  await writeFile(join(out, "plan.json"), JSON.stringify(plan), { flag: "wx", mode: 0o600 });
}

console.log(
  JSON.stringify({
    revision,
    yards: result.acceptedYards.length,
    preserved: result.preserved.length,
    vehicles: emitted,
    observedVins: result.observedVins.length,
    accounting: result.accounting,
    requests: result.requests,
    expectedSha256: receipt.expected,
    unexplainedDifferences: 0,
    observer,
    publisher,
  }),
);
