import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { HollanderstoresDurableCursor } from "../../../src/server/ingestion/hollanderstores-durable-cursor.ts";
import { HOLLANDERSTORES_YARDS as yards } from "../../../src/server/ingestion/hollanderstores-yard-metadata.ts";

export const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const hashPattern = /^[0-9a-f]{64}$/;
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const source = "hollanderstores";
const json = (bytes) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));

// readBlob accepts an exact private pathname exported from the producer store.
export async function readWinningRun(row, readBlob) {
  assert.equal(row.source, source);
  assert.equal(row.sourceRun, row.runId + ":" + source);
  assert.match(row.runId, uuid);
  assert.match(row.workflow, /^wrun_[A-Za-z0-9]+$/);
  assert.match(row.schedule, /^\d{4}-\d\d-\d\d$/);
  const scheduled = Date.parse(row.schedule + "T07:00:00Z");
  assert.ok(
    Number.isSafeInteger(scheduled) &&
      [row.started, row.completed, row.commitStarted, row.published].every(Number.isSafeInteger),
  );
  assert.equal(new Date(row.started).toISOString().slice(0, 10), row.schedule);
  assert.ok(
    row.started >= scheduled &&
      row.completed >= row.started &&
      row.commitStarted >= row.completed &&
      row.published >= row.commitStarted,
  );
  assert.equal(row.status, "success");
  assert.equal(row.acceptance, "accepted");
  assert.ok(typeof row.cursor === "string" && Buffer.byteLength(row.cursor) <= 2048);
  const { nativeReceipt, ...ref } = JSON.parse(row.cursor);
  assert.match(nativeReceipt, hashPattern, "Accepted run lacks its retained native receipt.");
  const cursor = HollanderstoresDurableCursor.parse(ref);
  const path = cursor.statePath?.split("/");
  assert.deepEqual(path?.slice(0, -1), ["ingestion-runs", row.runId, source, "checkpoint-state"]);
  assert.match(path.at(-1), /^state(?:-[a-zA-Z0-9]+)?\.json(?:-[a-zA-Z0-9]+)?\.gz$/);
  assert.equal(cursor.phase, "complete");
  assert.equal(cursor.requests, row.pages);
  const blob = async (hash, suffix, limit) => {
    assert.match(hash, hashPattern);
    const bytes = await readBlob(
      "rewrite/hollander-native/v1/" + row.runId + "/" + hash + suffix,
      limit,
    );
    assert.equal(sha(bytes), hash, "Retained winning Blob digest changed.");
    return bytes;
  };
  let digest = nativeReceipt,
    nextStart = cursor.requests;
  const steps = new Set(),
    seen = new Set(),
    cards = [];
  let terminal, closedAt;
  while (digest !== null) {
    assert.ok(
      seen.size < 128 && !seen.has(digest),
      "Repeated or oversized Hollander checkpoint chain.",
    );
    const link = json(await blob(digest, ".json", 16384));
    assert.equal(link.version, 1);
    assert.equal(link.source, source);
    assert.equal(link.step.runId, row.runId);
    assert.ok(
      typeof link.step.stepId === "string" &&
        link.step.stepId.length > 0 &&
        !steps.has(link.step.stepId),
    );
    assert.ok(Number.isSafeInteger(link.step.attempt) && link.step.attempt >= 1);
    steps.add(link.step.stepId);
    assert.ok(
      Number.isSafeInteger(link.requests) &&
        Number.isSafeInteger(link.beforeRequests) &&
        link.beforeRequests >= 0 &&
        link.requests <= nextStart &&
        link.requests >= link.beforeRequests &&
        link.requests <= link.beforeRequests + 1,
    );
    assert.match(link.checksum, /^[a-f0-9]{8}$/);
    if (!seen.size) {
      assert.equal(link.requests, cursor.requests);
      assert.equal(link.checksum, cursor.checksum);
      assert.ok(Number.isSafeInteger(link.closedAt) && link.closedAt <= row.completed);
      closedAt = link.closedAt;
      const compressed = await blob(link.terminal, ".json.gz", 96 * 1024 * 1024);
      terminal = json(gunzipSync(compressed, { maxOutputLength: 256 * 1024 * 1024 }));
    } else {
      assert.equal(link.terminal, null);
      assert.equal(link.closedAt, null);
    }
    if (link.expectedCard) {
      const index = yards.findIndex((y) => y.code === link.expectedCard.yard);
      assert.ok(index >= 0);
      const phase = link.expectedCard.phase;
      assert.ok(phase === "opening" || phase === "closing");
      const operation = (phase === "opening" ? 0 : cursor.requests - yards.length) + index + 1;
      assert.equal(link.requests, operation);
      assert.equal(link.beforeRequests, operation - 1);
      cards.push({ step: link.step, expected: link.expectedCard, document: link.document });
    } else assert.equal(link.document, null);
    seen.add(digest);
    nextStart = link.beforeRequests;
    digest = link.previous;
  }
  assert.equal(nextStart, 0, "Winning chain does not reach the initial checkpoint.");
  const state = await HollanderstoresDurableCursor.load(cursor, async () => terminal.checkpoint);
  assert.ok(
    state.startedAt >= row.started &&
      closedAt >= state.startedAt &&
      closedAt - state.startedAt <= 7200000,
  );
  assert.ok(
    Array.isArray(terminal.vehicles) &&
      terminal.vehicles.length === row.vehicles &&
      row.vehicles > 0,
  );
  assert.deepEqual(terminal.yards, yards);
  assert.ok(
    Array.isArray(terminal.observedVins) &&
      terminal.observedVins.every((v) => typeof v === "string"),
  );
  assert.deepEqual(terminal.observedVins, [...new Set(terminal.observedVins)].sort());
  assert.ok(
    terminal.knownMakes &&
      Object.values(terminal.knownMakes).every(
        (v) => typeof v === "string" && v.trim() && v.length <= 100,
      ),
  );
  return { state, terminal, cards: cards.reverse(), closedAt, nativeReceipt };
}
