import {
  NorthwestOrdinaryManifest,
  NorthwestOrdinaryRelease,
  NORTHWEST_MAX_MANIFEST_BYTES,
  invalidNorthwest,
  northwestDocumentKey,
  northwestDocumentPath,
  northwestManifestKey,
  northwestPredecessorKey,
  northwestPredecessorPath,
  replayNorthwestOrdinary,
} from "@junkyard-index/crawlers/northwest-ordinary";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Config, Effect, Redacted, Schema } from "effect";

const invalid = invalidNorthwest;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function read(path: string, expected: number) {
  return Effect.tryPromise({
    try: async () => {
      const file = Bun.file(path);

      if (file.size !== expected) throw new Error("Unexpected archive length");

      return file.bytes();
    },
    catch: () => invalid(`Missing accepted Northwest archive object ${path}.`),
  });
}

function verifiedBucket() {
  return Effect.gen(function* () {
    const bucket = yield* Config.String("NORTHWEST_RECEIPTS_BUCKET");

    if (!/^junkyard-index-rewrite-crawlreceipts-parallel-[a-z0-9]+$/.test(bucket))
      return yield* invalid("Use the project's parallel CrawlReceipts R2 bucket.");

    return new Bun.S3Client({
      bucket,
      region: "auto",
      endpoint: "https://2eb48085dd191ee2016d4a0d28498a68.r2.cloudflarestorage.com",
      accessKeyId: Redacted.value(yield* Config.Redacted("NORTHWEST_R2_ACCESS_KEY")),
      secretAccessKey: Redacted.value(yield* Config.Redacted("NORTHWEST_R2_SECRET_KEY")),
      sessionToken: Redacted.value(yield* Config.Redacted("NORTHWEST_R2_SESSION_TOKEN")),
    });
  });
}

function uploadOnce(bucket: Bun.S3Client, key: string, bytes: Uint8Array) {
  return Effect.tryPromise({
    try: async () => {
      const object = bucket.file(key);

      if (!(await object.exists())) await object.write(bytes);
      const stored = await object.bytes();

      if (stored.byteLength !== bytes.byteLength || sha256(stored) !== sha256(bytes))
        throw new Error("Content-addressed R2 readback disagrees with the source archive.");
    },
    catch: () =>
      invalid(
        "Northwest private R2 upload or readback failed. Hold the day and retry the same archive.",
      ),
  });
}

await Effect.runPromise(
  Effect.gen(function* () {
    const [root, mode] = process.argv.slice(2);

    if (!root || (mode !== undefined && mode !== "--publish-archive"))
      return yield* invalid(
        "Pass a private Northwest archive directory. Include --publish-archive to write its verified objects to R2.",
      );

    const releasePath = join(root, "release.json");
    const manifestPath = join(root, "manifest.json");
    const releaseSize = Bun.file(releasePath).size;
    const manifestSize = Bun.file(manifestPath).size;

    if (
      releaseSize < 1 ||
      releaseSize > 2048 ||
      manifestSize < 1 ||
      manifestSize > NORTHWEST_MAX_MANIFEST_BYTES
    )
      return yield* invalid("Northwest control files are absent or oversized.");

    const release = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(NorthwestOrdinaryRelease),
    )(new TextDecoder().decode(yield* read(releasePath, releaseSize)));

    const body = yield* read(manifestPath, manifestSize);

    const preliminary = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(NorthwestOrdinaryManifest),
    )(new TextDecoder().decode(body));

    const files = new Map(
      preliminary.documents.map((document) => [
        northwestDocumentKey(release, document),
        join(root, northwestDocumentPath(document)),
      ]),
    );

    const predecessorKey = northwestPredecessorKey(release, preliminary);
    const predecessorPath = join(root, northwestPredecessorPath(preliminary));
    files.set(predecessorKey, predecessorPath);

    const { manifest, result } = yield* replayNorthwestOrdinary(release, body, (key, size) => {
      const path = files.get(key);

      return path
        ? read(path, size)
        : Effect.fail(invalid("Northwest archive address is absent from the accepted manifest."));
    });

    if (mode === "--publish-archive") {
      const bucket = yield* verifiedBucket();
      yield* Effect.forEach(
        manifest.documents,
        (document) =>
          Effect.gen(function* () {
            const bytes = yield* read(join(root, northwestDocumentPath(document)), document.bytes);

            if (bytes.byteLength !== document.bytes || sha256(bytes) !== document.sha256)
              return yield* invalid("Northwest accepted archive body changed before transfer.");
            yield* uploadOnce(bucket, northwestDocumentKey(release, document), bytes);
          }),
        { concurrency: 6, discard: true },
      );
      const previous = manifest.predecessor.cursor;
      const cursor = yield* read(predecessorPath, previous.bytes);

      if (sha256(cursor) !== previous.sha256)
        return yield* invalid("Northwest predecessor cursor changed before transfer.");
      yield* uploadOnce(bucket, predecessorKey, cursor);
      yield* uploadOnce(bucket, northwestManifestKey(release), body);
    }

    console.log(
      JSON.stringify({
        release,
        dispatches: 0,
        accepted: result.vehicles.length,
        ...result.evidence,
        uploaded: mode === "--publish-archive",
      }),
    );
  }),
);
