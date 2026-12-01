import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { readChesterfieldArchive } from "./archive.ts";
import {
  type ChesterfieldEvidence,
  ChesterfieldEvidenceError,
  ChesterfieldCatalog,
  replayChesterfield,
} from "./census.ts";

const archive = process.env.CHESTERFIELD_REPLAY;

const controls = ["Richmond", "Fort Lee", "Southside"].map((yard) => ({
  yard,
  stock: "000000000001",
  identity: "0".repeat(64),
}));

test("refuses duplicate queries and missing or corrupt archived responses before releasing inventory", async () => {
  const query = { makeId: "298", modelId: "5017" };

  const input = Schema.decodeUnknownSync(ChesterfieldCatalog)({
    asOfMs: 0,
    previousAcceptedCount: null,
    appOrigin: "https://example.invalid",
    directory: { lower: "1962", upper: "2026", makes: [{ id: "298", label: "HONDA" }] },
    queries: [query],
    controls,
  });

  let reads = 0;

  const ports: ChesterfieldEvidence = {
    page: () =>
      Effect.sync(() => {
        reads++;

        return { sha256: "0".repeat(64), length: 1, bytes: Uint8Array.of(0) };
      }),
    photo: () =>
      Effect.fail(new ChesterfieldEvidenceError({ message: "Unexpected photo request." })),
  };

  expect(
    (
      await Effect.runPromise(
        replayChesterfield({ ...input, queries: [query, query] }, ports).pipe(Effect.result),
      )
    )._tag,
  ).toBe("Failure");
  expect(reads).toBe(0);
  expect(
    (await Effect.runPromise(replayChesterfield(input, ports).pipe(Effect.flip))).message,
  ).toContain("bytes or digest");
  expect(reads).toBe(1);
});

test("refuses a symlink or oversized manifest before parsing the archive", async () => {
  const root = await mkdtemp(join(tmpdir(), "chesterfield-manifest-"));

  try {
    const manifest = join(root, "manifest.json");
    await writeFile(join(root, "other"), "{}");
    await symlink("other", manifest);

    const linked = await Effect.runPromise(readChesterfieldArchive(root).pipe(Effect.flip));
    expect(linked.message).toContain("nonregular or oversized");

    await rm(manifest);
    await writeFile(manifest, Buffer.alloc(8_000_001));
    const oversized = await Effect.runPromise(readChesterfieldArchive(root).pipe(Effect.flip));
    expect(oversized.message).toContain("nonregular or oversized");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!archive)(
  "replays the complete dated catalog, verified photos and canonical publication",
  async () => {
    if (!archive) throw new Error("Set CHESTERFIELD_REPLAY to the private archive.");

    const { census, catalog, manifestSha256 } = await Effect.runPromise(
      readChesterfieldArchive(archive),
    );

    const manifestBytes = await readFile(join(archive, "manifest.json"));

    const expected = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(
      await readFile(join(archive, "expected.json"), "utf8"),
    );

    assert.deepEqual(census.vehicles, expected);
    expect(manifestSha256).toBe(createHash("sha256").update(manifestBytes).digest("hex"));
    expect(catalog.queries).toHaveLength(2138);
    expect(census.vehicles.filter((vehicle) => vehicle.imageUrl !== null)).toHaveLength(2226);
    expect(census.observedVins).toEqual([]);
    expect(census.recordsProcessed).toBe(2269);
    expect(census.recordsRejected).toBe(7);
    expect(census.duplicateVehicles).toBe(25);

    const scratch = await mkdtemp(join(tmpdir(), "chesterfield-replay-"));

    try {
      const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(
        manifestBytes.toString("utf8"),
      );

      const photos = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String))(
        manifest.photos,
      );

      const wrongHash = "0".repeat(64);

      const damaged = {
        ...manifest,
        photos: Object.fromEntries(Object.keys(photos).map((id) => [id, wrongHash])),
      };

      await cp(join(archive, "native"), join(scratch, "native"), { recursive: true });
      await mkdir(join(scratch, "photo"));
      await writeFile(join(scratch, "photo", wrongHash), "damaged photo");
      await writeFile(join(scratch, "manifest.json"), JSON.stringify(damaged));

      const brokenPhoto = await Effect.runPromise(
        readChesterfieldArchive(scratch).pipe(Effect.flip),
      );

      expect(brokenPhoto.message).toContain("Preserved Chesterfield photo");

      const controls = catalog.controls.map((row, i) =>
        i === 0 ? { ...row, identity: wrongHash } : row,
      );

      await writeFile(
        join(scratch, "manifest.json"),
        JSON.stringify({ ...manifest, catalog: { ...catalog, controls } }),
      );

      const absentControl = await Effect.runPromise(
        readChesterfieldArchive(scratch).pipe(Effect.flip),
      );

      expect(absentControl.message).toContain("newest-car control");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  300_000,
);
