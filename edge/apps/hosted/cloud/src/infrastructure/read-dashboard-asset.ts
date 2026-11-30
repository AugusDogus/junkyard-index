import type { ReadBucketClient } from "alchemy/Cloudflare/R2";
import { RuntimeContext } from "alchemy";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";

import { dashboardAssetKey, dashboardAssetType } from "./dashboard-asset.ts";

export const recoverDashboardAsset = Effect.fnUntraced(function* (
  path: string,
  method: string,
  response: HttpServerResponse.HttpServerResponse,
  bucket: ReadBucketClient,
) {
  const key = dashboardAssetKey(path);

  if (response.status !== 404 || key === null) return response;

  const contentType = dashboardAssetType(path);

  if (method === "HEAD") {
    const info = yield* bucket.head(key).pipe(Effect.provide(RuntimeContext.phantom));

    return info
      ? HttpServerResponse.empty({
          status: 200,
          headers: { "content-type": contentType, "content-length": String(info.size) },
        })
      : response;
  }

  const object = yield* bucket.get(key).pipe(Effect.provide(RuntimeContext.phantom));

  return object
    ? HttpServerResponse.stream(object.body, { contentType, contentLength: object.size })
    : response;
});
