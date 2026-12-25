import { RpcCallError } from "alchemy/Rpc";
import { Effect, Predicate, Schema } from "effect";
import type { InventoryReader } from "./api-worker.ts";
import { deserializeRequest, serializeResponse } from "./rpc-http.ts";

/** Carries the internal key that proves a fetch came from the marketing Worker. */
export const marketingCallerHeader = "x-junkyard-marketing-caller";

const Fetcher = Schema.declare(
  (value): value is { readonly fetch: (request: Request) => Promise<Response> } =>
    Predicate.hasProperty(value, "fetch") && Predicate.isFunction(value.fetch),
);

const PlacedApi = Schema.Struct({ binding: Fetcher, key: Schema.NonEmptyString });

/**
 * Reads the API through fetch() instead of RPC. Cloudflare runs RPC methods where the
 * caller runs, near the visitor. Only fetch() reaches the region `api.ts` asks for, next
 * to the database, so a search crosses the distance once instead of once per query.
 */
export function placedApi(
  api: InventoryReader,
  source: { readonly [Key in keyof typeof PlacedApi.Encoded]: unknown },
): InventoryReader {
  if (!Schema.is(PlacedApi)(source)) return api;
  const { binding, key } = source;

  return {
    ...api,
    readInventoryBuffered: (wire) =>
      Effect.tryPromise({
        try: async () => {
          const request = deserializeRequest(wire);
          request.headers.set(marketingCallerHeader, `Bearer ${key}`);

          return serializeResponse(await binding.fetch(request), {
            withoutBody: wire.method === "HEAD",
          });
        },
        catch: (cause) => new RpcCallError({ method: "readInventoryBuffered", cause }),
      }),
  };
}
