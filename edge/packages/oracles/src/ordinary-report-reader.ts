import { verifyToken } from "@distilled.cloud/cloudflare/accounts";
import { CredentialsFromEnv } from "@distilled.cloud/cloudflare/Credentials";
import { createTemporaryCredential } from "@distilled.cloud/cloudflare/r2";
import { Config, Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { CaptureFailed } from "./private-capture.ts";

export const account = "2eb48085dd191ee2016d4a0d28498a68";

export const ordinaryReportReader = (bucket: string) =>
  Effect.gen(function* () {
    if ((yield* Config.String("CLOUDFLARE_ACCOUNT_ID")) !== account)
      return yield* new CaptureFailed({
        message: "Use the parallel project's personal Cloudflare Alchemy profile.",
      });

    const parent = yield* verifyToken({ accountId: account }).pipe(
      Effect.mapError(
        () =>
          new CaptureFailed({
            message:
              "Could not verify the project account token. Restore the parallel Alchemy credentials.",
          }),
      ),
    );

    if (parent.status !== "active" || !parent.id)
      return yield* new CaptureFailed({
        message: "The project's Cloudflare account token is inactive or lacks an ID.",
      });

    const issued = yield* createTemporaryCredential({
      accountId: account,
      parentAccessKeyId: parent.id,
      permission: "object-read-only",
      bucket,
      prefixes: ["v1/vercel/"],
      ttlSeconds: 3600,
    }).pipe(
      Effect.mapError(
        () =>
          new CaptureFailed({
            message:
              "R2 could not issue temporary object-read-only credentials for ordinary crawl reports. Verify the project credential and bucket.",
          }),
      ),
    );

    const keys = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        accessKeyId: Schema.NonEmptyString,
        secretAccessKey: Schema.NonEmptyString,
        sessionToken: Schema.NonEmptyString,
      }),
    )(issued).pipe(
      Effect.mapError(
        () =>
          new CaptureFailed({
            message:
              "R2 returned incomplete session credentials. Retry the capture with the same interval.",
          }),
      ),
    );

    return new Bun.S3Client({
      region: "auto",
      endpoint: `https://${account}.r2.cloudflarestorage.com`,
      bucket,
      ...keys,
    });
  }).pipe(Effect.provide(CredentialsFromEnv), Effect.provide(FetchHttpClient.layer));
