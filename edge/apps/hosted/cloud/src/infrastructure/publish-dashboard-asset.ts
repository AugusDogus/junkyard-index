import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";

import { DashboardAssetName, dashboardAssetType } from "./dashboard-asset.ts";

class DashboardAssetPublicationFailed extends Schema.TaggedError<DashboardAssetPublicationFailed>()(
  "DashboardAssetPublicationFailed",
  { name: Schema.String, reason: Schema.String },
) {}

export const publishDashboardAsset = Effect.fnUntraced(function* (
  filename: string,
  bytes: Uint8Array<ArrayBuffer>,
  read: (key: string) => Promise<Response>,
  create: (key: string, body: Uint8Array<ArrayBuffer>, type: string) => Promise<Response>,
) {
  const name = yield* Schema.decodeUnknownEffect(DashboardAssetName)(filename);
  const key = "v1/assets/" + name;
  const fail = (reason: string) => new DashboardAssetPublicationFailed({ name, reason });

  const put = yield* Effect.tryPromise({
    try: () => create(key, bytes, dashboardAssetType(name)),
    catch: () => fail("Could not reach the release bucket. Retry the publication."),
  });

  if (!put.ok && put.status !== 412)
    return yield* fail(
      "Conditional asset upload returned HTTP " + put.status + ". Retry before deploying.",
    );

  const verified = yield* Effect.tryPromise({
    try: async () => {
      const response = await read(key);

      return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
    },
    catch: () => fail("Asset readback failed. Retry before deploying."),
  });

  if (verified === null)
    return yield* fail("The uploaded asset could not be read. Retry before deploying.");

  const sha = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");

  if (sha(verified) !== sha(bytes))
    return yield* fail(
      "Different bytes already own this asset URL. Rebuild with a new content hash.",
    );
});
