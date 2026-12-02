import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import {
  ChesterfieldCatalog,
  ChesterfieldEvidenceError,
  type ChesterfieldEvidence,
  resumeChesterfield,
} from "./census.ts";
import { discoverChesterfield } from "./discovery.ts";

const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

const nativeReceipt = Schema.Struct({
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8_000_000 })),
  sha256,
});

const manifest = Schema.fromJsonString(
  Schema.Struct({
    catalog: ChesterfieldCatalog,
    pages: Schema.Record(Schema.String, nativeReceipt),
    photos: Schema.Record(Schema.NonEmptyString.check(Schema.isMaxLength(1024)), sha256),
    opening: Schema.Struct({ "298": nativeReceipt }),
    models: Schema.Record(Schema.String, nativeReceipt),
    newest: nativeReceipt,
  }),
);

const fail = (message: string) => new ChesterfieldEvidenceError({ message });
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// Pin each directory while traversing the local Linux handoff. A renamed directory
// or symlink cannot redirect a later open to a file outside the selected archive.
const child = (directory: FileHandle, name: string) =>
  join("/proc/self/fd", String(directory.fd), name);

function openDirectory(path: string, label: string) {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: () => open(path, readFlags | constants.O_DIRECTORY),
      catch: () =>
        fail(
          "Cannot open Chesterfield " +
            label +
            " directory. Supply a local archive with materialized files.",
        ),
    }),
    (handle) => Effect.promise(() => handle.close()),
  );
}

function readBytes(directory: FileHandle, name: string, limit: number) {
  return Effect.tryPromise({
    try: async () => {
      const handle = await open(child(directory, name), readFlags);

      try {
        const stat = await handle.stat();

        if (!stat.isFile() || stat.size === 0 || stat.size > limit)
          throw new Error("Invalid archived file size or type.");

        // A concurrent append cannot allocate past the verified size.
        const buffer = Buffer.alloc(stat.size + 1);
        let offset = 0;

        while (offset < buffer.length) {
          const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);

          if (!bytesRead) break;
          offset += bytesRead;
        }

        if (offset !== stat.size) throw new Error("Archived file size changed during read.");

        return buffer.subarray(0, offset);
      } finally {
        await handle.close();
      }
    },
    catch: () =>
      fail(
        "Missing, nonregular or oversized Chesterfield archive file " +
          name +
          ". Rebuild the prepared archive.",
      ),
  });
}

function nativeBytes(directory: FileHandle, receipt: typeof nativeReceipt.Type | undefined) {
  return Effect.gen(function* () {
    if (!receipt) return yield* fail("Missing Chesterfield native response receipt.");

    const gzip = yield* readBytes(directory, receipt.sha256 + ".html.gz", 8_100_000);

    const bytes = yield* Effect.try({
      try: () => gunzipSync(gzip, { maxOutputLength: receipt.bytes }),
      catch: () => fail("Cannot decompress Chesterfield native response within its receipt size."),
    });

    if (bytes.length !== receipt.bytes || digest(bytes) !== receipt.sha256)
      return yield* fail("Archived Chesterfield native response differs from its receipt.");

    return { bytes, sha256: receipt.sha256, length: receipt.bytes };
  });
}

const utf8 = (bytes: Uint8Array) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => fail("Chesterfield archive contains invalid UTF-8."),
  });

/**
 * Replay one materialized archive. catalog.asOfMs is the legacy reference time.
 * Source observation and publication times require an independent producer receipt.
 */
export function readChesterfieldArchive(root: string) {
  return Effect.scoped(
    Effect.gen(function* () {
      const archive = yield* openDirectory(resolve(root), "archive");
      const raw = yield* readBytes(archive, "manifest.json", 8_000_000);
      const text = yield* utf8(raw);

      const input = yield* Schema.decodeUnknownEffect(manifest)(text, {
        onExcessProperty: "error",
      }).pipe(
        Effect.mapError(() =>
          fail("Invalid Chesterfield archive manifest. Check its catalog and receipts."),
        ),
      );

      const { catalog } = input;

      if (
        Object.keys(input.pages).length !== catalog.queries.length ||
        Object.keys(input.models).length !== catalog.directory.makes.length
      )
        return yield* fail(
          "Chesterfield page or directory receipt count differs from its catalog.",
        );

      const native = yield* openDirectory(child(archive, "native"), "native");
      const photo = yield* openDirectory(child(archive, "photo"), "photo");

      const document = (receipt: typeof nativeReceipt.Type | undefined) =>
        nativeBytes(native, receipt).pipe(Effect.flatMap(({ bytes }) => utf8(bytes)));

      const discovery = yield* discoverChesterfield({
        session: document(input.opening["298"]),
        newest: document(input.newest),
        models: (make) => document(input.models[make]),
      });

      if (
        discovery.yards.length !== 3 ||
        !isDeepStrictEqual(discovery.directory, catalog.directory) ||
        !isDeepStrictEqual(discovery.queries, catalog.queries)
      )
        return yield* fail(
          "Independent Chesterfield yard, make or model directory differs from the catalog.",
        );

      if (!isDeepStrictEqual(discovery.controls, catalog.controls))
        return yield* fail("Independent Chesterfield newest-car controls differ from the catalog.");

      const evidence: ChesterfieldEvidence = {
        page: ({ makeId, modelId }) => nativeBytes(native, input.pages[makeId + "/" + modelId]),
        photo: (blob) => {
          const hash = Object.hasOwn(input.photos, blob) && input.photos[blob];

          if (!hash)
            return Effect.fail(fail("Missing Chesterfield photo binding for a native donor."));

          return readBytes(photo, hash, 4_000_000).pipe(
            Effect.map((bytes) => ({ bytes, sha256: hash })),
          );
        },
      };

      let batch = yield* resumeChesterfield(catalog, evidence, null);
      const vehicles = [...batch.vehicles];
      const presence = [...batch.presence];

      while (batch.checkpoint !== null) {
        batch = yield* resumeChesterfield(catalog, evidence, batch.checkpoint);
        vehicles.push(...batch.vehicles);
        presence.push(...batch.presence);
      }

      const census = {
        vehicles,
        observedVins: presence.map((row) => row.vin),
        recordsProcessed: batch.recordsProcessed,
        recordsRejected: batch.recordsRejected,
        duplicateVehicles: batch.duplicateVehicles,
      };

      const formUrl = (make: string) =>
        "https://chesterfieldauto.com/search-our-inventory-by-location?SelectedMake.Id=" + make;

      const response = (method: "GET" | "POST", url: string, bodySha256: string) => ({
        method,
        urlSha256: digest(Buffer.from(url)),
        bodySha256,
      });

      const nativeResponses = [
        response("GET", formUrl("298"), input.opening["298"].sha256),
        response("GET", "https://chesterfieldauto.com/newest-cars", input.newest.sha256),
        ...Object.entries(input.models).map(([make, receipt]) =>
          response("GET", formUrl(make), receipt.sha256),
        ),
        ...Object.entries(input.pages).map(([query, receipt]) =>
          response("POST", formUrl(query.slice(0, query.indexOf("/"))), receipt.sha256),
        ),
      ];

      return {
        census,
        presence,
        yards: discovery.yards,
        catalog,
        manifestSha256: digest(raw),
        nativeResponses,
      };
    }),
  );
}
