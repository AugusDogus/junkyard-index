import { Effect, Result, Schema } from "effect";

export interface SiteAssetsBinding {
  readonly fetch: (request: Request) => Promise<Response>;
}

export class SiteAssetUnavailable extends Schema.TaggedError<SiteAssetUnavailable>()(
  "SiteAssetUnavailable",
  {},
) {}

const ASSET_RETRY_DELAYS_MS = [150, 350] as const;

export const cancelSiteAssetBody = (response: Response) =>
  Effect.promise(() => response.body?.cancel().catch(() => undefined) ?? Promise.resolve());

export const retrySiteAssetRead = <A, E, R>(read: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    for (let attempt = 0; ; attempt += 1) {
      const outcome = yield* Effect.result(read);

      if (Result.isSuccess(outcome)) return outcome.success;

      const delayMs = ASSET_RETRY_DELAYS_MS[attempt];

      if (delayMs === undefined) return yield* Effect.fail(outcome.failure);

      yield* Effect.sleep(delayMs);
    }
  });

export const fetchSiteAsset = (
  assets: SiteAssetsBinding,
  origin: URL,
  path: string,
  method: string,
) =>
  Effect.gen(function* () {
    const retryable = method === "GET" || method === "HEAD";
    const target = new URL(path, origin);

    for (let attempt = 0; ; attempt += 1) {
      const outcome = yield* Effect.result(
        Effect.tryPromise({
          try: () => assets.fetch(new Request(target, { method, redirect: "manual" })),
          catch: () => new SiteAssetUnavailable(),
        }),
      );

      const delayMs = ASSET_RETRY_DELAYS_MS[attempt];

      if (Result.isFailure(outcome)) {
        if (!retryable || delayMs === undefined) return yield* Effect.fail(outcome.failure);

        yield* Effect.sleep(delayMs);
        continue;
      }

      const response = outcome.success;

      if (!retryable || response.status < 500 || delayMs === undefined) return response;

      yield* cancelSiteAssetBody(response);
      yield* Effect.sleep(delayMs);
    }
  });

export const fetchSiteAssetText = (assets: SiteAssetsBinding, origin: URL, path: string) =>
  Effect.gen(function* () {
    const response = yield* fetchSiteAsset(assets, origin, path, "GET");

    if (response.status !== 200) {
      yield* cancelSiteAssetBody(response);

      return yield* new SiteAssetUnavailable();
    }

    return yield* Effect.tryPromise({
      try: () => response.text(),
      catch: () => new SiteAssetUnavailable(),
    });
  });
