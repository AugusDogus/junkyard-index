import {
  CaltonOrdinaryManifest,
  CaltonOrdinaryRelease,
  InvalidCaltonArchive,
  caltonDocumentKey,
  caltonDocumentPath,
  caltonManifestKey,
  replayCaltonOrdinary,
} from "@junkyard-index/crawlers/calton-ordinary";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Config, Effect, Redacted, Schema } from "effect";

const invalid = (message: string) => new InvalidCaltonArchive({ message });
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function read(path: string) {
  return Effect.tryPromise({
    try: () => Bun.file(path).bytes(),
    catch: () => invalid(`Missing accepted Calton archive object ${path}.`),
  });
}

function verifiedBucket() {
  return Effect.gen(function* () {
    const bucket = yield* Config.String("CALTON_RECEIPTS_BUCKET");

    if (!/^junkyard-index-rewrite-crawlreceipts-parallel-[a-z0-9]+$/.test(bucket))
      return yield* invalid("Use the project's parallel CrawlReceipts R2 bucket.");

    return new Bun.S3Client({
      bucket,
      region: "auto",
      endpoint: "https://2eb48085dd191ee2016d4a0d28498a68.r2.cloudflarestorage.com",
      accessKeyId: Redacted.value(yield* Config.Redacted("CALTON_R2_ACCESS_KEY")),
      secretAccessKey: Redacted.value(yield* Config.Redacted("CALTON_R2_SECRET_KEY")),
      sessionToken: Redacted.value(yield* Config.Redacted("CALTON_R2_SESSION_TOKEN")),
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
        "Calton private R2 upload or readback failed. Hold the day and retry the same archive.",
      ),
  });
}

await Effect.runPromise(
  Effect.gen(function* () {
    const [root, mode] = process.argv.slice(2);

    if (!root || (mode !== undefined && mode !== "--publish-archive"))
      return yield* invalid(
        "Pass a private Calton archive directory. Include --publish-archive to write its verified objects to R2.",
      );

    const release = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CaltonOrdinaryRelease))(
      new TextDecoder().decode(yield* read(join(root, "release.json"))),
    );

    const body = yield* read(join(root, "manifest.json"));

    const preliminary = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(CaltonOrdinaryManifest),
    )(new TextDecoder().decode(body));

    const files = new Map(
      preliminary.documents.map((document) => [
        caltonDocumentKey(release, document),
        join(root, caltonDocumentPath(document)),
      ]),
    );

    const { manifest, result } = yield* replayCaltonOrdinary(release, body, (key) => {
      const path = files.get(key);

      return path
        ? read(path)
        : Effect.fail(invalid("Calton archive address is absent from the accepted manifest."));
    });

    if (mode === "--publish-archive") {
      const bucket = yield* verifiedBucket();
      yield* Effect.forEach(
        manifest.documents,
        (document) =>
          Effect.gen(function* () {
            const bytes = yield* read(join(root, caltonDocumentPath(document)));

            if (bytes.byteLength !== document.bytes || sha256(bytes) !== document.sha256)
              return yield* invalid("Calton accepted archive body changed before transfer.");
            yield* uploadOnce(bucket, caltonDocumentKey(release, document), bytes);
          }),
        { concurrency: 6, discard: true },
      );
      yield* uploadOnce(bucket, caltonManifestKey(release), body);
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
