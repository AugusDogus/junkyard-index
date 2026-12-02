import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

const uuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{64}$/;
export const digest = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");
const zeroCursor = { afterLocationId: 0, locationIds: [], skip: 0 };
const position = ({ afterLocationId, locationIds, skip }) => ({
  afterLocationId,
  locationIds,
  skip,
});

async function identicalTree(left, right) {
  const names = await readdir(left);
  assert.deepEqual(
    names.sort(),
    (await readdir(right)).sort(),
    "Incomplete previous Row52 capture",
  );
  for (const entry of await readdir(left, { withFileTypes: true })) {
    const a = join(left, entry.name),
      b = join(right, entry.name);
    if (entry.isDirectory()) await identicalTree(a, b);
    else
      assert.equal(
        digest(await readFile(a)),
        digest(await readFile(b)),
        "Conflicting retained Row52 bytes",
      );
  }
}

function verifyObservation(doc, observation, day, runId) {
  assert(observation, "Missing independent Row52 observation");
  const { identity, witness } = observation;
  const url = new URL(doc.url);
  assert.equal(url.origin, "https://api.row52.com");
  assert(
    doc.stack === "vercel" && doc.mode === "observed",
    "Expected an ordinary observed document",
  );
  assert(sha.test(doc.sha256) && sha.test(doc.logicalKeySha256));
  assert(
    Number.isSafeInteger(doc.bytes) &&
      doc.bytes > 0 &&
      doc.bytes <= 8 * 1024 * 1024,
  );
  const expected = {
    source: "row52",
    stack: doc.stack,
    day,
    runId,
    attemptId: doc.attemptId,
    method: "GET",
    requestBodySha256: digest(""),
    targetSha256: digest(doc.url),
    localYards: doc.localYards,
    logicalKeySha256: doc.logicalKeySha256,
  };
  for (const [key, value] of Object.entries(expected))
    assert.deepEqual(
      identity[key],
      value,
      "Row52 observation mismatch: " + key,
    );
  assert.equal(witness.receivedAt, doc.receivedAt);
  assert(
    Number.isSafeInteger(doc.receivedAt) &&
      Number.isSafeInteger(witness.sentAt) &&
      Number.isSafeInteger(witness.finishedAt) &&
      witness.sentAt <= doc.receivedAt &&
      doc.receivedAt <= witness.finishedAt,
  );
  const outcome = witness.outcome;
  assert(
    outcome.kind === "document" &&
      outcome.status >= 200 &&
      outcome.status < 300,
  );
  assert.equal(outcome.sha256, doc.sha256);
  assert.equal(outcome.size, doc.bytes);
}

async function retainRun({
  row,
  day,
  observations,
  ordinarySha256,
  ledgerSha256,
  stage,
  readers,
}) {
  const run = row.run_id;
  assert(
    uuid.test(run) && row.source === "row52" && row.id === run + ":row52",
    "Invalid accepted Row52 identity",
  );
  assert(
    Number.isSafeInteger(row.inventory_published_at) &&
      row.inventory_published_at >= row.started_at,
    "Missing enclosing inventory publication",
  );
  const cursor = JSON.parse(row.next_cursor);
  assert(
    cursor &&
      (!Object.hasOwn(cursor, "source") || cursor.source === row.source),
    "Foreign terminal cursor",
  );
  const head = cursor.nativeReceipt;
  assert(
    head &&
      Number.isSafeInteger(head.ordinal) &&
      head.ordinal >= 0 &&
      head.ordinal < 4096,
    "Missing or invalid native receipt",
  );
  let pin = head.sha256,
    expectedAfter = position(cursor);
  const docs = new Set(),
    chunks = [];
  const { checkpoint, body } = await readers(day, run);
  async function save(key, bytes) {
    const path = join(stage, key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  }
  for (let index = head.ordinal; index >= 0; index--) {
    assert(
      typeof pin === "string" && sha.test(pin),
      "Invalid checkpoint digest",
    );
    const raw = await checkpoint(
      "row52-native/v1/" + day + "/" + run + "/" + pin + ".json",
      1024 * 1024,
    );
    assert.equal(digest(raw), pin, "Checkpoint digest mismatch");
    const chunk = JSON.parse(raw);
    assert(
      chunk.version === 1 &&
        chunk.source === row.source &&
        chunk.day === day &&
        chunk.runId === run &&
        chunk.ordinal === index,
      "Checkpoint belongs to another run or ordinal",
    );
    assert.equal(
      chunk.status,
      index === head.ordinal ? "complete" : "paused",
      "Wrong checkpoint status",
    );
    assert.deepEqual(chunk.after, expectedAfter, "Broken cursor chain");
    assert(
      Array.isArray(chunk.documents) &&
        chunk.documents.length >= 1 &&
        chunk.documents.length <= 64,
    );
    for (const doc of chunk.documents) {
      assert(
        uuid.test(doc.attemptId) && !docs.has(doc.attemptId),
        "Invalid or repeated physical attempt",
      );
      verifyObservation(doc, observations.get(doc.attemptId), day, run);
      const key =
        "archive/observed/row52/" +
        day +
        "/" +
        run +
        "/" +
        doc.attemptId +
        "/body";
      const bytes = await body(key, doc.bytes);
      assert.equal(bytes.length, doc.bytes);
      assert.equal(digest(bytes), doc.sha256, "R2 body digest mismatch");
      await save(key, bytes);
      docs.add(doc.attemptId);
    }
    await save("checkpoints/" + pin + ".json", raw);
    chunks.push(pin);
    expectedAfter = chunk.before;
    pin = chunk.previous;
  }
  assert.equal(pin, null, "First checkpoint has an unexpected predecessor");
  assert.deepEqual(
    expectedAfter,
    zeroCursor,
    "First checkpoint starts after the beginning",
  );
  await save("source-run.json", JSON.stringify(row));
  const receipt = {
    day,
    runId: run,
    ordinarySha256,
    ledgerSha256,
    chunks: chunks.reverse(),
    documents: docs.size,
  };
  await save("custody.json", JSON.stringify(receipt));
  return receipt;
}

export async function retainDay(day, ordinary, ledger, output, readers) {
  assert(/^\d{4}-\d{2}-\d{2}$/.test(day));
  const start = Date.parse(day + "T00:00:00Z"),
    end = start + 86400000;
  assert.equal(new Date(start).toISOString().slice(0, 10), day);
  const observations = new Map();
  for (const entry of JSON.parse(ledger).observations) {
    assert(
      !observations.has(entry.identity.attemptId),
      "Duplicate ledger identity",
    );
    observations.set(entry.identity.attemptId, entry);
  }
  const accepted = JSON.parse(ordinary).runs.filter(
    (row) =>
      row.source === "row52" &&
      row.status === "success" &&
      row.acceptance_status === "accepted" &&
      row.started_at >= start &&
      row.started_at < end,
  );
  assert(accepted.length > 0, "No accepted ordinary Row52 run for " + day);
  assert.equal(
    new Set(accepted.map((r) => r.run_id)).size,
    accepted.length,
    "Duplicate ordinary run",
  );
  const pins = {
    ordinarySha256: digest(ordinary),
    ledgerSha256: digest(ledger),
  };
  await mkdir(output, { recursive: true, mode: 0o700 });
  const errors = [],
    receipts = [];
  for (const row of accepted) {
    const stage = await mkdtemp(join(output, ".pending-"));
    try {
      const receipt = await retainRun({
        row,
        day,
        observations,
        ...pins,
        stage,
        readers,
      });
      const final = join(output, row.run_id);
      try {
        await rename(stage, final);
      } catch (e) {
        if (e.code !== "ENOTEMPTY" && e.code !== "EEXIST") throw e;
        await identicalTree(stage, final);
      }
      receipts.push(receipt);
    } catch (cause) {
      errors.push(new Error("Row52 capture held for " + row.id, { cause }));
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  if (errors.length)
    throw new AggregateError(errors, "Incomplete Row52 checkpoint custody");
  return receipts;
}
