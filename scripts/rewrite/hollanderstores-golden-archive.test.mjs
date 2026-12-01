import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import {
  describeArchive,
  digest,
  requireArchive,
  rosterBytes,
} from "./hollanderstores-golden-archive.mjs";

const yards = ["one", "two"].map((code) => ({ code, websiteUrl: "https://" + code + ".example/" }));
const content = Buffer.from("<html>Generated roster</html>");
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "hollander-synthetic-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cohort = join(dir, "cohort");
  await mkdir(cohort);
  const rows = [];
  for (const yard of yards) {
    for (const suffix of ["", "-closing"]) {
      const file = yard.code + suffix + ".html";
      // Deliberately reverse the independently recorded phases for yard two.
      const offset = (yard.code === "two") === (suffix === "") ? 60 : 0;
      rows.push({
        status: 200,
        file,
        url: yard.websiteUrl + "VehicleDealerSearch",
        method: "POST",
        body: "hdnChangeDisplay=card",
        bytes: content.length,
        sha256: digest(content),
        started: 1700000000 + offset,
        finished: 1700000001 + offset,
      });
      await writeFile(join(cohort, file + ".gz"), gzipSync(content));
    }
  }
  async function inventory(entries = rows) {
    await writeFile(join(cohort, "requests.json"), JSON.stringify(entries));
    return describeArchive(dir, yards, "synthetic");
  }
  return { dir, cohort, rows, inventory };
}

test("distinct successful requests may have identical bytes and reversed timestamps", async (t) => {
  const { dir, rows, inventory } = await setup(t);
  const manifest = await inventory([{ ...rows[0], status: 503 }, ...rows]);
  requireArchive(manifest);
  assert.deepEqual(
    manifest.yards.map((y) => y.chronology),
    ["opening-file-fetched-first", "closing-file-fetched-first"],
  );
  for (const yard of manifest.yards) {
    assert.notEqual(yard.opening.index, yard.closing.index);
    assert.equal(yard.opening.sha256, yard.closing.sha256);
    assert.deepEqual(await rosterBytes(dir, yard.code, yard.closing), content);
  }
});

test("a successful request cannot stand in for the other phase or another origin", async (t) => {
  const { cohort, rows, inventory } = await setup(t);
  const mutations = [
    { status: 429 },
    { url: "https://wrong.example/VehicleDealerSearch" },
    { finalUrl: "https://wrong.example/login" },
    { method: "GET" },
    { body: "hdnChangeDisplay=list" },
    { data: { hdnChangeDisplay: "list" } },
    { bytes: 0 },
    { sha256: "unverified" },
  ];
  for (const patch of mutations) {
    const result = await inventory(
      rows.map((entry, i) => (i === 1 ? { ...entry, ...patch } : entry)),
    );
    assert.equal(result.yards[0].closing, null);
    assert.throws(() => requireArchive(result), /one/);
  }
  const shared = { ledger: "ledger", index: 0 };
  assert.throws(
    () => requireArchive({ yards: [{ code: "one", opening: shared, closing: shared }] }),
    /same request/,
  );
  assert.throws(() => requireArchive({ yards: [{ code: "one" }, { code: "one" }] }));
  const duplicateSuccess = await inventory([...rows, rows[1]]);
  assert.throws(() => requireArchive(duplicateSuccess), /one/);
  await rm(join(cohort, "one-closing.html.gz"));
  const noBody = await inventory();
  assert.throws(() => requireArchive(noBody), /one/);
});

test("the digest and declared decompressed length bind the specific body", async (t) => {
  const { dir, cohort, inventory } = await setup(t);
  const yard = (await inventory()).yards[0],
    ref = yard.opening;
  await assert.rejects(rosterBytes(dir, yard.code, { ...ref, sha256: "0".repeat(64) }), /differs/);
  await assert.rejects(
    rosterBytes(dir, yard.code, { ...ref, bytes: content.length + 1 }),
    /differs/,
  );
  await assert.rejects(rosterBytes(dir, yard.code, { ...ref, bytes: content.length - 1 }));
  await assert.rejects(
    rosterBytes(dir, yard.code, { ...ref, bytes: 41 * 1024 * 1024 }),
    /Unusable/,
  );
  await assert.rejects(
    rosterBytes(dir, "strickerauto", { ...ref, bytes: 51 * 1024 * 1024 }),
    /Unusable/,
  );
  const path = join(cohort, "one.html.gz");
  await writeFile(path, (await readFile(path)).subarray(0, -8));
  await assert.rejects(rosterBytes(dir, yard.code, ref));
});

test("root manifest schema and sparse independent receipts preserve unknown timing", async (t) => {
  const { dir, cohort, rows } = await setup(t);
  for (const { file } of rows) {
    await writeFile(join(dir, file + ".gz"), await readFile(join(cohort, file + ".gz")));
  }
  await rm(cohort, { recursive: true });
  await writeFile(
    join(dir, "manifest.json"),
    JSON.stringify({
      responses: rows.map(({ started, finished, body, method, ...receipt }) => receipt),
    }),
  );
  const manifest = await describeArchive(dir, yards, "synthetic");
  requireArchive(manifest);
  assert.ok(
    manifest.yards.every(
      (y) =>
        y.chronology === "order-unverified" &&
        y.opening.recordedForm === null &&
        y.opening.recordedMethod === null,
    ),
  );
});
