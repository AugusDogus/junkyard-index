import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { HOLLANDERSTORES_YARDS as yards } from "../../../src/server/ingestion/hollanderstores-yard-metadata.ts";
import { parseHollanderstoresPage } from "../../../src/server/ingestion/hollanderstores-parser.ts";
import { hollanderstoresSnapshot } from "../../../src/server/ingestion/hollanderstores-snapshot.ts";
import { HollanderstoresCursor } from "../../../src/server/ingestion/hollanderstores-cursor.ts";
import { HollanderstoresDurableCursor } from "../../../src/server/ingestion/hollanderstores-durable-cursor.ts";
import { prepare } from "./prepare.mjs";
import { verifyLargeObjectMetadata } from "./card-evidence.mjs";
import { sha, source } from "./winning-links.mjs";

const encode = (value) => Buffer.from(JSON.stringify(value));
function fixture(onlyFirst, corrupt) {
  const runId = randomUUID(),
    day = "2026-12-01",
    started = Date.parse(day + "T07:01:00Z");
  const files = new Map(),
    rosters = [];
  const active = yards.reduce((a, b) => (a.minimum < b.minimum ? a : b));
  const pages = yards.map((yard, i) => {
    const count = yard === active ? yard.minimum : 1;
    const cards = Array.from({ length: count }, (_, j) => {
      const serial = String(j + 1).padStart(8, "0");
      const check = [...serial].reduce((n, v, k) => n + Number(v) * (9 - k), 0) % 11;
      const vin = yard === active ? "00000000" + (check === 10 ? "X" : check) + serial : "INVALID";
      return (
        '<div class="individualPartHolder"><span>&#39;20 Ford Focus</span><li>VIN ' +
        vin +
        "</li><li>Stock# " +
        j +
        '</li><a href="/VehicleDealerShowParts/' +
        yard.tenant +
        "/" +
        (j + 1) +
        '">car</a></div>'
      );
    });
    const html =
      '<html><a class="hpdcLogo">' +
      yard.logo +
      "</a><p>Showing " +
      count +
      " Vehicles in Inventory</p>" +
      cards.join("") +
      "</html>";
    rosters.push(Buffer.from(html));
    return parseHollanderstoresPage(html, i);
  });
  const snap = hollanderstoresSnapshot(pages, {});
  const { checksum: initialHash, ...initial } = HollanderstoresCursor.initial();
  expect(initialHash).toHaveLength(8);
  const state = HollanderstoresCursor.checkpoint({
    ...initial,
    phase: "complete",
    startedAt: started,
    pages,
    closed: yards.length,
    requests: 2 * yards.length,
    preserved: snap.rejectedYards,
  });
  const cursor = HollanderstoresDurableCursor.checkpoint(state);
  const store = (bytes, suffix) => {
    const digest = sha(bytes);
    files.set("blob/rewrite/hollander-native/v1/" + runId + "/" + digest + suffix, bytes);
    return digest;
  };
  const terminal = store(
    gzipSync(
      encode({
        checkpoint: state,
        vehicles: snap.vehicles,
        observedVins: snap.observedVins,
        yards,
        knownMakes: {},
      }),
    ),
    ".json.gz",
  );
  let previous = null,
    savedAttempt,
    firstAttempt;
  for (let n = 1; n <= state.requests; n++) {
    const i = (n - 1) % yards.length,
      yard = yards[i];
    const phase = n <= yards.length ? "opening" : "closing",
      done = n === state.requests;
    if (onlyFirst && i !== 0 && !done) continue;
    const selected = !onlyFirst || i === 0;
    let doc = null;
    if (selected) {
      const attemptId = randomUUID(),
        body = rosters[i],
        t = started + n * 3;
      const logicalKeySha256 = sha(JSON.stringify([source, phase, yard.code, 1]));
      doc = {
        day,
        phase,
        yard: yard.code,
        attemptId,
        logicalKeySha256,
        bytes: body.length,
        sha256: sha(body),
        sentAt: t,
        receivedAt: t + 1,
        finishedAt: t + 2,
      };
      const identity = {
        source,
        stack: "vercel",
        day,
        runId,
        attemptId,
        method: "POST",
        localYards: [yard.code],
        logicalKeySha256,
        targetSha256: sha(yard.websiteUrl + "VehicleDealerSearch"),
        requestBodySha256: sha("hdnChangeDisplay=card"),
      };
      const outcome = {
        kind: "document",
        size: body.length,
        sha256: doc.sha256,
        status: 200,
        contentType: "text/html",
      };
      const record = {
        identity,
        witness: { sentAt: t, receivedAt: t + 1, finishedAt: t + 2, outcome },
      };
      if (n === 1) firstAttempt = attemptId;
      if (corrupt && n === state.requests) record.identity.attemptId = firstAttempt;
      files.set("pg/" + attemptId + ".json", encode(record));
      files.set(
        "r2/archive/observed/" + source + "/" + day + "/" + runId + "/" + attemptId + "/body",
        body,
      );
      savedAttempt = attemptId;
    }
    previous = store(
      encode({
        version: 1,
        source,
        step: { runId, stepId: "s" + n, attempt: 1 },
        previous,
        beforeRequests: n - 1,
        requests: n,
        checksum: done ? cursor.checksum : "12345678",
        expectedCard: selected ? { yard: yard.code, phase } : null,
        document: doc,
        terminal: done ? terminal : null,
        closedAt: done ? started + 1000 : null,
      }),
      ".json",
    );
  }
  const row = {
    source,
    schedule: day,
    runId,
    sourceRun: runId + ":" + source,
    workflow: "wrun_test",
    status: "success",
    acceptance: "accepted",
    started,
    completed: started + 1000,
    commitStarted: started + 1500,
    published: started + 2000,
    pages: state.requests,
    vehicles: snap.vehicles.length,
    cursor: JSON.stringify({
      ...cursor,
      nativeReceipt: previous,
      statePath:
        "ingestion-runs/" + runId + "/" + source + "/checkpoint-state/state.json-abc123.gz",
    }),
  };
  return { row, files, savedAttempt };
}
const run = async (f) => {
  const staged = new Map();
  const result = await prepare(
    f.row,
    async (path) => {
      const bytes = f.files.get(path);
      if (!bytes) throw Error("Missing fixture.");
      return bytes;
    },
    async (k, v) => staged.set(k, v),
  );
  return { result, staged };
};

test("closes 126 winning card receipts and every published field into a candidate archive", async () => {
  const { result, staged } = await run(fixture(false, false));
  expect(result.archive).toBe("complete");
  expect(result.pairedYards).toBe(63);
  const manifest = [...staged].find(([key]) => key.includes("/manifest/"))?.[1];
  expect(JSON.parse(manifest.toString()).ordinaryClock).toEqual({
    commitStartedAt: Date.parse("2026-12-01T07:01:01.500Z"),
    publishedAt: Date.parse("2026-12-01T07:01:02.000Z"),
  });
  expect(result.rate).toBe("unverified");
  expect([...staged.keys()].some((k) => k.startsWith("accepted/"))).toBe(false);
});

test("selected yards qualify independently and missing endpoint evidence cannot close a source day", async () => {
  const f = fixture(true, false);
  const { result, staged } = await run(f);
  expect(result.pairedYards).toBe(1);
  expect(result.archive).toBe("partial");
  expect(staged.size).toBe(0);
  f.files.delete("pg/" + f.savedAttempt + ".json");
  await expect(run(f)).rejects.toThrow("Missing fixture.");
});

test("rejects foreign archive custody and historical accepted rows without the winning chain", async () => {
  const f = fixture(false, true);
  await expect(run(f)).rejects.toThrow();
  const c = JSON.parse(f.row.cursor);
  delete c.nativeReceipt;
  f.row.cursor = JSON.stringify(c);
  await expect(run(f)).rejects.toThrow();
});

test("uses exact listed and downloaded R2 versions when S3 omits the stored checksum", () => {
  const key = "archive/observed-large/hollanderstores/attempt/body";
  const size = 18 * 1024 * 1024;
  const sha256 = sha("winning archive");
  const proof = {
    listedETag: "a".repeat(32),
    readbackETag: "a".repeat(32),
    listedLastModified: "2026-12-03T08:00:00Z",
    bodyReadbackSha256: sha256,
  };
  const head = { key, size, checksums: { sha256: null }, proof };
  expect(() =>
    verifyLargeObjectMetadata(head, key, size, sha256),
  ).not.toThrow();
  expect(() =>
    verifyLargeObjectMetadata({ ...head, proof: undefined }, key, size, sha256),
  ).toThrow();
  expect(() =>
    verifyLargeObjectMetadata(
      { ...head, proof: { ...proof, readbackETag: "b".repeat(32) } },
      key,
      size,
      sha256,
    ),
  ).toThrow();
  expect(() =>
    verifyLargeObjectMetadata(
      { ...head, checksums: { sha256: sha("wrong archive") } },
      key,
      size,
      sha256,
    ),
  ).toThrow();
});
