import { Effect, Schema } from "effect";

export class SiteAssetUnavailable extends Schema.TaggedError<SiteAssetUnavailable>()(
  "SiteAssetUnavailable",
  {},
) {}

const ASSET_RETRY_DELAYS_MS = [150, 350] as const;

export const fetchSiteAsset = (
  assets: { fetch(request: Request): Promise<Response> },
  origin: URL,
  path: string,
  method: string,
) =>
  Effect.gen(function* () {
    const retryable = method === "GET" || method === "HEAD";
    const target = new URL(path, origin);

    for (let attempt = 0; ; attempt += 1) {
      const response = yield* Effect.tryPromise({
        try: () => assets.fetch(new Request(target, { method, redirect: "manual" })),
        catch: () => new SiteAssetUnavailable(),
      });

      const delayMs = ASSET_RETRY_DELAYS_MS[attempt];

      if (!retryable || response.status < 500 || delayMs === undefined) return response;

      yield* Effect.promise(
        () => response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
      );
      yield* Effect.sleep(delayMs);
    }
  });
