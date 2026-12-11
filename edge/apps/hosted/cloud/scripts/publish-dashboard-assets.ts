import { isAbsolute, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Config, Effect, FileSystem, Schema } from "effect";
import { CredentialsFromEnv } from "@distilled.cloud/cloudflare/Credentials";
import { FetchHttpClient } from "effect/http";
import { assetPublisherSession } from "./asset-publisher-session.ts";
import { publishDashboardAsset } from "../src/infrastructure/publish-dashboard-asset.ts";

import { siteAssetRelease } from "../src/infrastructure/site-asset-release.ts";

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

  const client = yield* assetPublisherSession(
    yield* Config.NonEmptyString("DASHBOARD_R2_ACCOUNT"),
    yield* Config.NonEmptyString("DASHBOARD_R2_BUCKET"),
  ).pipe(Effect.provide(CredentialsFromEnv), Effect.provide(FetchHttpClient.layer));

  for (const directory of new Set([current, ...retained])) {
    const entries = yield* siteAssetRelease(directory);

    for (const path of entries) {
      const bytes = new Uint8Array(yield* fs.readFile(join(directory, path)));

      yield* publishDashboardAsset(
        path,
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

    yield* Effect.logInfo("Verified immutable site assets", { count: entries.length });
  }
});

await Effect.runPromise(publish.pipe(Effect.provide(NodeServices.layer)));
