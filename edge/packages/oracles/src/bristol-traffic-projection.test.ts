import { expect, test } from "bun:test";
import { Effect } from "effect";
import { fixture, fixtureBucket, fixtureKey } from "./bristol-projection-fixtures.test-support.ts";
import { projectBristolTraffic } from "./bristol-traffic-projection.ts";

test("reconstructs the R2 manifest and matches physical pages to private step windows", async () => {
  const { raw, manifest, join, ledger } = await Effect.runPromise(fixture());

  const projected = await Effect.runPromise(
    projectBristolTraffic(
      raw,
      JSON.stringify(manifest),
      fixtureBucket,
      JSON.stringify(join),
      fixtureKey,
    ),
  );

  expect(projected.pagesByRun).toEqual([2, 3]);
  expect(projected.reportsByChunk).toEqual([1, 1]);
  expect(projected.missingFailures).toBe(0);
  expect(projected.joinDigest).toBe(ledger.joinDigest);
  expect(projected.minimumGapMs).toBe(2900);
  expect(projected.groups).toHaveLength(1);
  expect(projected.groups[0]?.dispatched).toBe(5);

  for (const secret of [
    "private-run",
    "private-workflow",
    "alshnedauto.com",
    "00000000-0000",
    "private-chunk",
    "T00:00:",
  ]) {
    expect(JSON.stringify(projected)).not.toContain(secret);
  }
});

test("rejects altered receipts, raw bytes, private joins and extension fields", async () => {
  const { raw, manifest, join } = await Effect.runPromise(fixture());

  for (const [r, m, j] of [
    [raw, { ...manifest, prefix: "v1/cloudflare/" }, join],
    [raw + " ", manifest, join],
    [raw, { ...manifest, manifestSha256: "0".repeat(64) }, join],
    [raw, { ...manifest, objectBytes: manifest.objectBytes - 1 }, join],
    [raw, { ...manifest, secondListPages: 0 }, join],
    [raw, { ...manifest, matchedManifests: 1 }, join],
    [raw, { ...manifest, bucket: fixtureBucket + "other" }, join],
    [raw, manifest, { ...join, steps: [{ run: join.runCount, start: 0, end: 3 }] }],
    [raw, manifest, { ...join, privateId: "sensitive" }],
  ] as const) {
    const effect = projectBristolTraffic(
      r,
      JSON.stringify(m),
      fixtureBucket,
      JSON.stringify(j),
      fixtureKey,
    );

    expect(await Effect.runPromise(Effect.isFailure(effect))).toBe(true);
  }
});

test("checks every forward dispatch identifier, row count and physical count against independent R2 bodies", async () => {
  const { raw, manifest, join } = await Effect.runPromise(fixture("2026-12-02"));
  const native = join.nativeBatches;

  if (!native?.[0]) throw Error("Missing fixture dispatch identity");

  const project = (batches: typeof native) =>
    Effect.runPromise(
      projectBristolTraffic(
        raw,
        JSON.stringify(manifest),
        fixtureBucket,
        JSON.stringify({ ...join, nativeBatches: batches }),
        fixtureKey,
      ),
    );

  const valid = await project(native);
  expect(valid.nativeDeliveryReports).toBe(2);
  expect(valid.issues).toEqual([]);

  for (const batch of [
    native.slice(1),
    [...native, { ...native[0], tag: "a".repeat(64) }],
    native.map((b) => ({ ...b, step: 1 - b.step })),
    native.map((b) => ({ ...b, step: 200 })),
    native.map((b) => ({ ...b, rows: b.rows + 1 })),
    native.map((b) => ({ ...b, dispatches: b.dispatches - 1 })),
  ])
    expect((await project(batch)).issues).toContain("native-dispatches-versus-r2");
  await expect(project([native[0], native[0]])).rejects.toThrow();
});
