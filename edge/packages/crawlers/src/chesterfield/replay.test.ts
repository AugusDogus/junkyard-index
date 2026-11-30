import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { discoverChesterfield } from "./discovery.ts";
import { gunzipSync } from "node:zlib";
import {
  type ChesterfieldEvidence,
  ChesterfieldEvidenceError,
  ChesterfieldCatalog,
  replayChesterfield,
} from "./census.ts";

const archive = process.env.CHESTERFIELD_REPLAY;
const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

const nativeReceipt = Schema.Struct({
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8_000_000 })),
  sha256: digest,
});

const manifest = Schema.Struct({
  catalog: ChesterfieldCatalog,
  pages: Schema.Record(Schema.String, nativeReceipt),
  photos: Schema.Record(Schema.String, digest),
  opening: Schema.Record(Schema.String, nativeReceipt),
  models: Schema.Record(Schema.String, nativeReceipt),
  newest: nativeReceipt,
});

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

test.skipIf(!archive)(
  "replays the complete dated catalog, verified photos and canonical publication",
  async () => {
    if (!archive) throw new Error("Set CHESTERFIELD_REPLAY to the private archive.");

    const input = Schema.decodeUnknownSync(manifest)(
      await Bun.file(join(archive, "manifest.json")).json(),
    );

    let pages = 0,
      photos = 0;

    const evidence: ChesterfieldEvidence = {
      page: (query) =>
        Effect.tryPromise({
          try: async () => {
            const receipt = input.pages[query.makeId + "/" + query.modelId];

            if (!receipt) throw new Error("Missing query receipt.");

            const bytes = gunzipSync(
              await Bun.file(join(archive, "native", receipt.sha256 + ".html.gz")).arrayBuffer(),
              { maxOutputLength: receipt.bytes },
            );

            pages++;

            return { bytes, sha256: receipt.sha256, length: receipt.bytes };
          },
          catch: () =>
            new ChesterfieldEvidenceError({ message: "Missing or oversized archived inventory." }),
        }),
      photo: (blob) =>
        Effect.tryPromise({
          try: async () => {
            const sha256 = input.photos[blob];

            if (!sha256) throw new Error("Missing photo binding.");
            const file = Bun.file(join(archive, "photo", sha256));

            if (file.size > 4_000_000) throw new Error("Oversize.");
            photos++;

            return { bytes: new Uint8Array(await file.arrayBuffer()), sha256 };
          },
          catch: () =>
            new ChesterfieldEvidenceError({ message: "Missing archived photo binding or bytes." }),
        }),
    };

    const rawDiscovery = (r: typeof nativeReceipt.Type | undefined) =>
      Effect.tryPromise({
        try: async () => {
          if (!r) throw new Error("Missing native discovery receipt.");

          const bytes = gunzipSync(
            await Bun.file(join(archive, "native", r.sha256 + ".html.gz")).arrayBuffer(),
            { maxOutputLength: r.bytes },
          );

          assert.equal(bytes.length, r.bytes);
          assert.equal(createHash("sha256").update(bytes).digest("hex"), r.sha256);

          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        },
        catch: () =>
          new ChesterfieldEvidenceError({
            message: "Archived discovery receipt is missing or corrupt.",
          }),
      });

    const discovery = await Effect.runPromise(
      discoverChesterfield({
        session: rawDiscovery(Object.values(input.opening)[0]),
        newest: rawDiscovery(input.newest),
        models: (make) => rawDiscovery(input.models[make]),
      }),
    );

    assert.deepEqual(discovery.directory, input.catalog.directory);
    assert.deepEqual(discovery.queries, input.catalog.queries);
    assert.deepEqual(discovery.controls, input.catalog.controls);
    assert.equal(discovery.yards.length, 3);
    const result = await Effect.runPromise(replayChesterfield(input.catalog, evidence));

    const expected: Schema.Json = Schema.decodeUnknownSync(Schema.Json)(
      await Bun.file(join(archive, "expected.json")).json(),
    );

    assert.deepEqual(result.vehicles, expected);
    expect(pages).toBe(2138);
    expect(photos).toBe(2226);
    expect(result.observedVins).toEqual([]);
    expect(result.recordsProcessed).toBe(2269);
    expect(result.recordsRejected).toBe(7);
    expect(result.duplicateVehicles).toBe(25);

    const tampered = {
      ...evidence,
      photo: (id: string) =>
        evidence.photo(id).pipe(Effect.map((photo) => ({ ...photo, sha256: "0".repeat(64) }))),
    };

    const brokenPhoto = await Effect.runPromise(
      replayChesterfield(input.catalog, tampered).pipe(Effect.flip),
    );

    expect(brokenPhoto.message).toContain("Preserved Chesterfield photo");

    const controls = input.catalog.controls.map((row, i) =>
      i === 0 ? { ...row, identity: "0".repeat(64) } : row,
    );

    const absentControl = await Effect.runPromise(
      replayChesterfield({ ...input.catalog, controls }, evidence).pipe(Effect.flip),
    );

    expect(absentControl.message).toContain("newest-car control");
  },
  300_000,
);
