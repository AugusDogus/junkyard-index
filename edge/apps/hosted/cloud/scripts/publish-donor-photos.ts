import { createHash } from "node:crypto";
import { join } from "node:path";
import { CredentialsFromEnv } from "@distilled.cloud/cloudflare/Credentials";
import { NodeServices } from "@effect/platform-node";
import { Config, Effect, FileSystem, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { assetPublisherSession } from "./asset-publisher-session.ts";
import { photoHash, photoSize, photoType } from "../src/photos/donor-photo.ts";

const Manifest = Schema.fromJsonString(
  Schema.Array(Schema.Tuple([photoHash, photoSize, photoType])),
);

class PhotoCopyFailed extends Schema.TaggedError<PhotoCopyFailed>()("PhotoCopyFailed", {
  hash: Schema.String,
  reason: Schema.String,
}) {}

const copy = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* Config.NonEmptyString("DONOR_PHOTO_DIRECTORY");
  const bucket = yield* Config.NonEmptyString("DONOR_PHOTO_BUCKET");

  if (!/^junkyard-index-rewrite-donorphotos-(?:parallel|production)-[a-z0-9]+$/u.test(bucket))
    return yield* new PhotoCopyFailed({
      hash: "",
      reason: "Select the native Junkyard Index DonorPhotos bucket.",
    });
  const account = yield* Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID");

  const photos = yield* Schema.decodeUnknownEffect(Manifest)(
    yield* fs.readFileString(join(directory, "manifest.json")),
  );

  const client = yield* assetPublisherSession(account, bucket, "donor-photos");
  yield* Effect.forEach(
    photos,
    ([hash, size, type]) =>
      Effect.gen(function* () {
        const bytes = yield* fs.readFile(join(directory, hash));
        const fail = (reason: string) => new PhotoCopyFailed({ hash, reason });

        if (bytes.length !== size || createHash("sha256").update(bytes).digest("hex") !== hash)
          return yield* fail(
            "Exported bytes disagree with the manifest. Repeat the source export.",
          );

        const key = "donor-photos/" + hash;

        const send = (method: "GET" | "PUT") =>
          Effect.tryPromise({
            try: () =>
              method === "PUT"
                ? fetch(client.presign(key, { method, type, expiresIn: 60 }), {
                    method,
                    headers: { "content-type": type, "if-none-match": "*" },
                    body: new Uint8Array(bytes),
                    redirect: "error",
                  })
                : fetch(client.presign(key, { method, expiresIn: 60 }), { redirect: "error" }),
            catch: () => fail("R2 request failed. Retry the publication with a fresh session."),
          });

        const stored = yield* send("PUT");

        if (!stored.ok && stored.status !== 412)
          return yield* fail(
            "Conditional upload returned HTTP " + stored.status + ". Retry the publication.",
          );

        const result = yield* send("GET");

        if (
          !result.ok ||
          result.headers.get("content-type") !== type ||
          Number(result.headers.get("content-length")) !== size
        )
          return yield* fail("Stored photo metadata disagrees with the export.");

        const verified = yield* Effect.tryPromise({
          try: () => result.arrayBuffer(),
          catch: () => fail("Incomplete photo readback. Retry the publication."),
        });

        if (createHash("sha256").update(new Uint8Array(verified)).digest("hex") !== hash)
          return yield* fail("Stored bytes disagree with the immutable content hash.");
      }),
    { concurrency: 8, discard: true },
  );
  yield* Effect.logInfo("Verified preserved donor photos", { count: photos.length });
});

await Effect.runPromise(
  copy.pipe(
    Effect.provide(CredentialsFromEnv),
    Effect.provide(FetchHttpClient.layer),
    Effect.provide(NodeServices.layer),
  ),
);
