import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { Effect } = await import(
  createRequire(new URL("../../../edge/packages/crawlers/package.json", import.meta.url)).resolve(
    "effect",
  )
);
import { collectHollanderPage } from "../../../edge/packages/crawlers/src/hollanderstores/census-page.ts";
import { observedCardKey } from "../../../edge/packages/crawlers/src/hollanderstores/archive.ts";
import { HOLLANDER_YARDS } from "../../../edge/packages/crawlers/src/hollanderstores/yards.ts";
import { parseHollanderstoresPage } from "../../../src/server/ingestion/hollanderstores-parser.ts";
import { sha, uuid, hashPattern, source } from "./winning-links.mjs";

const sizes = {
  aabcoautoparts: 24,
  flap: 26,
  nwaupiautoparts: 32,
  pascoauto: 27,
  strickerauto: 50,
};
const form = "hdnChangeDisplay=card";

export function verifyLargeObjectMetadata(head, key, size, sha256) {
  assert.equal(head.key, key);
  assert.equal(head.size, size);
  if (head.checksums?.sha256 === null) {
    // The S3 facade may omit native R2's stored SHA-256. Match the exact listed
    // version and its independently downloaded body, which verifyCard hashes below.
    const { listedETag, readbackETag, listedLastModified, bodyReadbackSha256 } =
      head.proof ?? {};
    assert.match(listedETag, /^[a-f0-9]{32}$/);
    assert.equal(readbackETag, listedETag);
    assert.ok(
      typeof listedLastModified === "string" &&
        Number.isFinite(Date.parse(listedLastModified)),
    );
    assert.equal(bodyReadbackSha256, sha256);
  } else {
    assert.equal(head.checksums?.sha256, sha256);
  }
}

export async function verifyCard(link, run, state, closedAt, read) {
  const { document: doc, expected } = link;
  assert.ok(doc, "The winning physical card has no archive acknowledgement.");
  const index = HOLLANDER_YARDS.findIndex((y) => y.code === expected.yard);
  const yard = HOLLANDER_YARDS[index];
  assert.ok(yard && ["opening", "closing"].includes(expected.phase));
  assert.match(doc.attemptId, uuid);
  assert.match(doc.sha256, hashPattern);
  assert.equal(doc.yard, yard.code);
  assert.equal(doc.phase, expected.phase);
  assert.ok([doc.sentAt, doc.receivedAt, doc.finishedAt].every(Number.isSafeInteger));
  assert.ok(
    doc.sentAt >= state.startedAt &&
      doc.receivedAt >= doc.sentAt &&
      doc.finishedAt >= doc.receivedAt &&
      doc.finishedAt <= closedAt,
  );
  assert.equal(doc.day, new Date(doc.sentAt).toISOString().slice(0, 10));
  const url = yard.websiteUrl + "VehicleDealerSearch";
  const logicalKeySha256 = sha(JSON.stringify([source, doc.phase, doc.yard, 1]));
  assert.equal(doc.logicalKeySha256, logicalKeySha256);
  const identity = {
    source,
    stack: "vercel",
    day: doc.day,
    runId: run,
    attemptId: doc.attemptId,
    method: "POST",
    localYards: [doc.yard],
    logicalKeySha256,
    targetSha256: sha(url),
    requestBodySha256: sha(form),
  };
  assert.ok(
    Number.isSafeInteger(doc.bytes) &&
      doc.bytes > 0 &&
      doc.bytes <= (sizes[yard.code] ?? 16) * 1024 * 1024,
  );
  const key = observedCardKey(run, doc.sentAt, doc.attemptId, doc.bytes);
  const times = { sentAt: doc.sentAt, receivedAt: doc.receivedAt, finishedAt: doc.finishedAt };
  if (doc.bytes <= 16 * 1024 * 1024) {
    const record = JSON.parse(await read("pg/" + doc.attemptId + ".json", 16384));
    assert.deepEqual(record, {
      identity,
      witness: {
        ...times,
        outcome: {
          kind: "document",
          size: doc.bytes,
          sha256: doc.sha256,
          status: 200,
          contentType: "text/html",
        },
      },
    });
  } else {
    const head = JSON.parse(await read("r2-head/" + doc.attemptId + ".json", 16384));
    verifyLargeObjectMetadata(head, key, doc.bytes, doc.sha256);
    assert.deepEqual(JSON.parse(head.customMetadata.receipt), {
      identity,
      ...times,
      size: doc.bytes,
      sha256: doc.sha256,
    });
  }
  const raw = await read("r2/" + key, doc.bytes);
  assert.equal(raw.length, doc.bytes);
  assert.equal(sha(raw), doc.sha256);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  const pinned = parseHollanderstoresPage(text, index);
  const parsed = await Effect.runPromise(
    collectHollanderPage(yard, async (number) => {
      assert.equal(number, 1);
      return text;
    }),
  );
  assert.deepEqual(parsed, pinned, "Native and candidate parsed fields differ.");
  if (doc.phase === "opening")
    assert.deepEqual(parsed, state.pages[index], "Opening differs from accepted checkpoint.");
  return {
    page: parsed,
    receipt: {
      phase: doc.phase,
      yard: doc.yard,
      attemptId: doc.attemptId,
      startedAt: doc.sentAt,
      receivedAt: doc.receivedAt,
      finishedAt: doc.finishedAt,
      url,
      method: "POST",
      form,
      status: 200,
      mime: "text/html",
      sha256: doc.sha256,
      bytes: doc.bytes,
    },
  };
}
