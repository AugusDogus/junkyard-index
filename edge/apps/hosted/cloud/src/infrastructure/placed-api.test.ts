import { expect, test } from "bun:test";
import { Effect, Option } from "effect";
import type { InventoryReader } from "./api-worker.ts";
import { decodePlacedApi, marketingCallerHeader, placedApi } from "./placed-api.ts";
import { serializeRequestInit } from "./rpc-http.ts";

const rpc: InventoryReader = {
  readInventory: () => Effect.succeed(new Response("rpc")),
  readInventoryBuffered: () =>
    Effect.succeed({ status: 200, statusText: "", headers: [], body: null }),
};

const read = (api: InventoryReader, wire: ReturnType<typeof serializeRequestInit>) =>
  Effect.runPromise(api.readInventoryBuffered(wire));

test("sends the same request through fetch with the caller key, and keeps redirects", async () => {
  const seen: Request[] = [];

  const binding = {
    fetch: async (request: Request) => {
      seen.push(request);

      return new Response(null, { status: 308, headers: { location: "/junkyards/ohio" } });
    },
  };

  const url = "https://junkyardindex.com/internal/dashboard-search?q=civic";

  const response = await read(
    placedApi(rpc, { binding, key: "secret" }),
    // A visitor cannot supply the key: it is always replaced.
    serializeRequestInit(url, { headers: { cookie: "a=1", [marketingCallerHeader]: "forged" } }),
  );

  expect(response.status).toBe(308);
  expect(response.headers).toContainEqual(["location", "/junkyards/ohio"]);
  expect(seen[0]?.url).toBe(url);
  expect(seen[0]?.redirect).toBe("manual");
  expect(seen[0]?.headers.get("cookie")).toBe("a=1");
  expect(seen[0]?.headers.get(marketingCallerHeader)).toBe("Bearer secret");
});

test("needs both the binding and the key, and reports a failed fetch", async () => {
  const binding = { fetch: () => Promise.reject(new Error("unreachable")) };

  expect(Option.isNone(decodePlacedApi({ binding: undefined, key: "secret" }))).toBe(true);
  expect(Option.isNone(decodePlacedApi({ binding, key: undefined }))).toBe(true);

  const failed = placedApi(rpc, { binding, key: "secret" }).readInventoryBuffered(
    serializeRequestInit("https://junkyardindex.com/api/status"),
  );

  expect(await Effect.runPromise(Effect.isFailure(failed))).toBe(true);
});
