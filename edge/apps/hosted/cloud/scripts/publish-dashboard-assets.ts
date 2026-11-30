import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Config, Effect, FileSystem, Redacted, Schema } from "effect";
import { publishDashboardAsset } from "../src/infrastructure/publish-dashboard-asset.ts";

class EmptyAssetRelease extends Schema.TaggedError<EmptyAssetRelease>()("EmptyAssetRelease", {
  message: Schema.String,
}) {}

const publish = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const current = yield* Config.NonEmptyString("DASHBOARD_SITE_DIRECTORY");

  const retained = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Array(
        Schema.NonEmptyString.check(
          Schema.makeFilter(isAbsolute, { expected: "an absolute retained site directory" }),
        ),
      ),
    ),
  )(yield* Config.String("DASHBOARD_RETAINED_SITES").pipe(Config.withDefault("[]")));

  const accountId = yield* Schema.decodeUnknownEffect(
    Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)),
  )(yield* Config.NonEmptyString("DASHBOARD_R2_ACCOUNT"));

  const client = new Bun.S3Client({
    endpoint: "https://" + accountId + ".r2.cloudflarestorage.com",
    region: "auto",
    bucket: yield* Config.NonEmptyString("DASHBOARD_R2_BUCKET"),
    accessKeyId: yield* Config.NonEmptyString("DASHBOARD_R2_TOKEN_ID"),
    secretAccessKey: createHash("sha256")
      .update(Redacted.value(yield* Config.Redacted("DASHBOARD_R2_TOKEN")))
      .digest("hex"),
  });

  for (const directory of new Set([current, ...retained])) {
    const folder = join(directory, "assets");
    const entries = yield* fs.readDirectory(folder);

    if (!entries.length)
      return yield* new EmptyAssetRelease({
        message: "Dashboard build contains no client assets. Rebuild before deploying.",
      });

    for (const name of entries) {
      const bytes = new Uint8Array(yield* fs.readFile(join(folder, name)));
      yield* publishDashboardAsset(
        name,
        bytes,
        (key) =>
          fetch(client.presign(key, { method: "GET", expiresIn: 60 }), { redirect: "error" }),
        (key, body, type) =>
          fetch(client.presign(key, { method: "PUT", expiresIn: 60, type }), {
            method: "PUT",
            body,
            headers: { "if-none-match": "*", "content-type": type },
            redirect: "error",
          }),
      );
    }

    yield* Effect.logInfo("Verified immutable dashboard assets", { count: entries.length });
  }
});

await Effect.runPromise(publish.pipe(Effect.provide(NodeServices.layer)));
