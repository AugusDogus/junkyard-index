// bun scripts/rewrite/hollander/prepare.mjs <private export directory> <new output directory> [yard code]
// Input layout: accepted.json (one Turso row with its exact next_cursor text), blob/<pathname>,
// pg/<attempt>.json, r2/<key>, and for large cards r2-head/<attempt>.json (stored SHA256 or the matched listing and readback proof).
import assert from "node:assert/strict";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { HOLLANDER_YARDS as yards } from "../../../edge/packages/crawlers/src/hollanderstores/yards.ts";
import { hollanderFieldDigest } from "../../../edge/apps/hosted/cloud/src/hollander/fields.ts";
import { decodeHollanderHandoff } from "../../../edge/apps/hosted/cloud/src/hollander/handoff.ts";
import { winningTerminal } from "../../../edge/apps/hosted/cloud/src/hollander/checkpoint.ts";
import { assessHollanderYard } from "../../../edge/packages/crawlers/src/hollanderstores/census-admission.ts";
import { hollanderDrift } from "../../../edge/packages/crawlers/src/hollanderstores/census-drift.ts";
import { hollanderVin } from "../../../edge/packages/crawlers/src/hollanderstores/vin.ts";
import { hollanderIdentity } from "../../../edge/packages/crawlers/src/hollanderstores/vehicle.ts";
import { censusDigest } from "../../../edge/packages/crawlers/src/alshned/archive.ts";
import { verifyCard } from "./card-evidence.mjs";
import { readWinningRun, sha, source } from "./winning-links.mjs";

function indexTerminal(state, terminal) {
  const missing = new Set(),
    native = new Set(),
    seen = new Set(),
    conflicts = new Set();
  for (const page of state.pages) {
    for (const row of page.rows) {
      const id = hollanderIdentity(row.vin);
      if (id) {
        if (seen.has(id)) conflicts.add(id);
        seen.add(id);
      }
      const vin = hollanderVin(row.vin);
      if (vin) (row.make?.trim() ? native : missing).add(vin);
    }
  }
  const vehicles = new Map(yards.map((y) => [y.code, []]));
  const distinct = new Set();
  for (const v of terminal.vehicles) {
    assert.ok(v.source === source && vehicles.has(v.locationCode) && !distinct.has(v.vin));
    distinct.add(v.vin);
    vehicles.get(v.locationCode).push(v);
  }
  for (const vin of Object.keys(terminal.knownMakes)) assert.ok(native.has(vin));
  const lookup = (vin) =>
    Object.hasOwn(state.decoded, vin) ? state.decoded[vin] : (terminal.knownMakes[vin] ?? null);
  return {
    vehicles,
    lookup,
    conflicts,
    batches: [
      ["missing", [...missing]],
      ["native", [...native].filter((v) => !missing.has(v))],
    ],
  };
}

export async function prepare(row, read, put, onlyYard) {
  if (onlyYard !== undefined)
    assert.ok(
      yards.some((y) => y.code === onlyYard),
      "Select a registered Hollander yard.",
    );
  const { state, terminal, cards, closedAt, nativeReceipt } = await readWinningRun(
    row,
    (path, max) => read("blob/" + path, max),
  );
  const index = indexTerminal(state, terminal);
  const day = row.schedule,
    runId = row.runId;
  const checkpointSha256 = sha(row.cursor);
  const prefix = "archive/" + source + "/" + day + "/" + runId + "/";
  const identity = { source, day, runId, checkpointSha256, nativeReceipt };
  const preserved = new Set(state.preserved?.map((y) => y.code));
  const protectedVins = new Set(),
    attempts = new Set(),
    seenKeys = new Set();
  const byYard = new Map(),
    rosters = [];
  let previousFinish = state.startedAt;
  for (const link of cards) {
    const key = link.expected.phase + "/" + link.expected.yard;
    assert.ok(!seenKeys.has(key));
    seenKeys.add(key);
    if (!link.document || (onlyYard && link.expected.yard !== onlyYard)) continue;
    const { receipt, page } = await verifyCard(link, runId, state, closedAt, read);
    assert.ok(!attempts.has(receipt.attemptId) && receipt.startedAt >= previousFinish);
    attempts.add(receipt.attemptId);
    previousFinish = receipt.finishedAt;
    rosters.push(receipt);
    const yardIndex = yards.findIndex((y) => y.code === receipt.yard);
    const yard = yards[yardIndex];
    const result = byYard.get(yard.code) ?? { yard: yard.code, phases: [], status: "partial" };
    result.phases.push(receipt.phase);
    byYard.set(yard.code, result);
    if (receipt.phase !== "closing" || result.phases[0] !== "opening") continue;
    const opening = state.pages[yardIndex];
    const drift = hollanderDrift(opening, page);
    const admission =
      drift === null
        ? assessHollanderYard(
            yard,
            opening,
            index.lookup,
            new Date(state.startedAt).getUTCFullYear(),
            index.conflicts,
          )
        : null;
    const staged = admission?.kind === "accepted" ? admission.stage : null;
    assert.equal(
      !staged,
      preserved.has(yard.code),
      "Winning yard disposition changed at " + yard.code,
    );
    const vehicles = staged?.vehicles ?? [];
    assert.deepEqual(
      vehicles,
      index.vehicles.get(yard.code),
      "Winning vehicle fields differ at " + yard.code,
    );
    for (const vin of staged?.observedVins ?? []) protectedVins.add(vin);
    Object.assign(result, {
      status: staged ? "accepted" : "preserved",
      vehicles: vehicles.length,
      vehicleFieldsSha256: hollanderFieldDigest(vehicles),
    });
  }
  const qualified = [...byYard.values()].filter((y) => y.status !== "partial");
  const report = {
    day,
    runId,
    capturedCards: rosters.length,
    pairedYards: qualified.length,
    perYard: [...byYard.values()],
    rate: "unverified",
  };
  if (qualified.length !== yards.length) return { ...report, archive: "partial" };
  assert.deepEqual([...protectedVins].sort(), terminal.observedVins);
  const writeJson = async (folder, value) => {
    const bytes = Buffer.from(JSON.stringify(value)),
      hash = sha(bytes);
    await put(prefix + folder + "/" + hash, bytes);
    return { sha256: hash, bytes: bytes.length };
  };
  const makes = [];
  for (const [purpose, vins] of index.batches)
    for (let start = 0; start < vins.length; start += 50) {
      const batch = vins.slice(start, start + 50);
      makes.push({
        purpose,
        membersSha256: sha(batch.join(";")),
        ...(await writeJson("bodies", batch.map(index.lookup))),
      });
    }
  const fields = {
    yards: yards.map((y, i) => ({
      code: y.code,
      metadata: censusDigest(terminal.yards[i]),
      count: index.vehicles.get(y.code).length,
      vehicles: hollanderFieldDigest(index.vehicles.get(y.code)),
    })),
    observedVins: censusDigest(terminal.observedVins),
  };
  const fieldsSha256 = (await writeJson("fields", fields)).sha256;
  const manifest = {
    version: 1,
    ...identity,
    startedAt: state.startedAt,
    closedAt,
    ordinaryClock: { commitStartedAt: row.commitStarted, publishedAt: row.published },
    rosters,
    fieldsSha256,
    makes,
  };
  const bytes = Buffer.from(JSON.stringify(manifest));
  const candidate = { ...identity, manifestSha256: sha(bytes) };
  decodeHollanderHandoff(bytes, candidate, Date.now());
  winningTerminal(Buffer.from(row.cursor), candidate);
  await put(prefix + "checkpoints/" + checkpointSha256, Buffer.from(row.cursor));
  await put(prefix + "manifest/" + candidate.manifestSha256, bytes);
  // A later independent physical dispatch closure authorizes promotion of this candidate.
  return { ...report, archive: "complete", candidate };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [root, out, onlyYard] = process.argv.slice(2);
  assert.ok(root && out, "Supply the private input export and a new private output directory.");
  await mkdir(out, { mode: 0o700 });
  const read = async (key, max) => {
    const file = await open(join(root, key), "r");
    try {
      const stat = await file.stat();
      assert.ok(stat.isFile() && stat.size > 0 && stat.size <= max);
      const data = await file.readFile();
      assert.equal(data.length, stat.size);
      return data;
    } finally {
      await file.close();
    }
  };
  const put = async (key, bytes) => {
    assert.ok(key.startsWith("archive/hollanderstores/") && !key.includes(".."));
    const path = join(out, key);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try {
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      assert.deepEqual(await readFile(path), bytes);
    }
  };
  const result = await prepare(JSON.parse(await read("accepted.json", 65536)), read, put, onlyYard);
  await writeFile(join(out, "qualification.json"), JSON.stringify(result), {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    JSON.stringify({
      day: result.day,
      archive: result.archive,
      pairedYards: result.pairedYards,
      rate: result.rate,
    }),
  );
}
