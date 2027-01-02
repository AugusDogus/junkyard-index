import type { ReadBucketClient } from "alchemy/Cloudflare/R2";
import { RuntimeContext } from "alchemy";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";

import { dashboardAssetKey, dashboardAssetType } from "./dashboard-asset.ts";
import { retrySiteAssetRead } from "./site-asset.ts";

export const recoverDashboardAsset = Effect.fnUntraced(function* (
  path: string,
  method: string,
  response: HttpServerResponse.HttpServerResponse,
  bucket: Pick<ReadBucketClient, "get" | "head">,
) {
  if (method !== "GET" && method !== "HEAD") return response;

  const key = dashboardAssetKey(path);

  if (key === null) return response;

  // Workers Static Assets can omit Content-Length on a successful native HEAD.
  // Publication already verified that the retained object has the same bytes.
  if (method === "HEAD" && response.status === 200 && !response.headers["content-length"]) {
    const info = yield* retrySiteAssetRead(
      bucket.head(key).pipe(Effect.provide(RuntimeContext.phantom)),
    );

    return info
      ? HttpServerResponse.setHeader(response, "content-length", String(info.size))
      : response;
  }

  if (response.status !== 404) return response;

  const contentType = dashboardAssetType(path);

  if (method === "HEAD") {
    const info = yield* retrySiteAssetRead(
      bucket.head(key).pipe(Effect.provide(RuntimeContext.phantom)),
    );

    return info
      ? HttpServerResponse.empty({
          status: 200,
          headers: { "content-type": contentType, "content-length": String(info.size) },
        })
      : response;
  }

  const object = yield* retrySiteAssetRead(
    bucket.get(key).pipe(Effect.provide(RuntimeContext.phantom)),
  );

  return object
    ? HttpServerResponse.stream(object.body, { contentType, contentLength: object.size })
    : response;
});
