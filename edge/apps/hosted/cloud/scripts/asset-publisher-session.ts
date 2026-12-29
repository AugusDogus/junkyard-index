import { none as withoutRetries } from "@distilled.cloud/cloudflare/Retry";
import { verifyToken as verifyAccountToken } from "@distilled.cloud/cloudflare/accounts";
import { verifyToken as verifyUserToken } from "@distilled.cloud/cloudflare/user";
import { createTemporaryCredential } from "@distilled.cloud/cloudflare/r2";
import { Effect, Schema } from "effect";

class AssetSessionUnavailable extends Schema.TaggedError<AssetSessionUnavailable>()(
  "AssetSessionUnavailable",
  { message: Schema.String },
) {}

const prefixes = {
  dashboard: ["v1/assets/", "v1/_astro/"],
  "donor-photos": ["donor-photos/"],
  // The home page's yard list is one of the site's content-named assets.
  snapshots: ["yard-snapshots/", "site-snapshots/", "v1/_astro/"],
};

const session = Schema.Struct({
  accessKeyId: Schema.NonEmptyString,
  secretAccessKey: Schema.NonEmptyString,
  sessionToken: Schema.NonEmptyString,
});

export const assetPublisherSession = Effect.fnUntraced(function* (
  accountId: string,
  bucket: string,
  purpose: keyof typeof prefixes = "dashboard",
) {
  if (accountId !== "2eb48085dd191ee2016d4a0d28498a68")
    return yield* new AssetSessionUnavailable({
      message: "Use the Junkyard Index Cloudflare account.",
    });

  const parent = yield* verifyAccountToken({ accountId }).pipe(
    withoutRetries,
    Effect.catch(() => verifyUserToken({}).pipe(withoutRetries)),
    Effect.mapError(
      () =>
        new AssetSessionUnavailable({
          message:
            "Could not verify the project deployment token. Restore the parallel Alchemy credentials.",
        }),
    ),
  );

  if (parent.status !== "active" || !parent.id)
    return yield* new AssetSessionUnavailable({
      message: "The project deployment token is inactive or has no ID.",
    });

  const issued = yield* createTemporaryCredential({
    accountId,
    bucket,
    parentAccessKeyId: parent.id,
    permission: "object-read-write",
    prefixes: prefixes[purpose],
    ttlSeconds: 900,
  }).pipe(
    withoutRetries,
    Effect.mapError(
      () =>
        new AssetSessionUnavailable({
          message:
            "R2 could not issue temporary publication credentials. Check the project token's object permissions on the retained asset bucket.",
        }),
    ),
  );

  const credentials = yield* Schema.decodeUnknownEffect(session)(issued).pipe(
    Effect.mapError(
      () =>
        new AssetSessionUnavailable({
          message: "R2 returned an incomplete publication session. Retry before deploying.",
        }),
    ),
  );

  return new Bun.S3Client({
    region: "auto",
    endpoint: "https://" + accountId + ".r2.cloudflarestorage.com",
    bucket,
    ...credentials,
  });
});
