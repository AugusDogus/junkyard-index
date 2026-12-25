import { afterEach, expect, test } from "bun:test";
import { Effect, Fiber, TestClock, TestContext } from "effect";
import { fetchPipesControl } from "./pipes-client";
import { ProviderRefusedDeferred } from "./provider-chunk-clock";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const immediate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
function response(
  body: BodyInit | null,
  headers: Record<string, string>,
  status = 200,
) {
  globalThis.fetch = Object.assign(
    async () => new Response(body, { status, headers }),
    { preconnect: originalFetch.preconnect },
  );
  return Effect.runPromise(
    fetchPipesControl({ kind: "context", index: 0 }, immediate),
  );
}
test("Pipes rejects partial status, wrong MIME, missing bodies and dishonest length", async () => {
  await expect(
    response("body", { "content-type": "text/html" }, 206),
  ).rejects.toThrow("HTTP 200");
  await expect(
    response("body", { "content-type": "application/json" }),
  ).rejects.toThrow("HTTP 200");
  await expect(response(null, { "content-type": "text/html" })).rejects.toThrow(
    "no body",
  );
  await expect(
    response("body", { "content-type": "text/html", "content-length": "5" }),
  ).rejects.toThrow("Incomplete");
  await expect(
    response("body", {
      "content-type": "text/html",
      "content-range": "bytes 0-3/5",
    }),
  ).rejects.toThrow("HTTP 200");
});
test("Pipes rejects oversized and invalid UTF-8 bodies", async () => {
  await expect(
    response(new Uint8Array(4 * 1024 * 1024 + 1), {
      "content-type": "text/html",
    }),
  ).rejects.toThrow("4 MiB");
  await expect(
    response(new Uint8Array([255]), { "content-type": "text/html" }),
  ).rejects.toThrow();
});
test("Pipes shares one request deadline across fetch and complete body reading", async () => {
  let calls = 0;
  const headers = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign(
    async () => {
      calls++;
      return headers.promise;
    },
    { preconnect: originalFetch.preconnect },
  );
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        Effect.either(
          fetchPipesControl({ kind: "context", index: 0 }, immediate),
        ),
      );
      yield* TestClock.adjust("12 seconds");
      // Headers arrive at 12 s and the body stalls: only 8 s remain.
      headers.resolve(
        new Response(new ReadableStream<Uint8Array>({}), {
          headers: { "content-type": "text/html" },
        }),
      );
      yield* Effect.promise(
        () => new Promise<void>((resolve) => setImmediate(resolve)),
      );
      yield* TestClock.adjust("7999 millis");
      expect(fiber.unsafePoll()).toBeNull();
      yield* TestClock.adjust("1 millis");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(calls).toBe(1);
  if (result._tag !== "Left")
    throw new Error("Expected the shared deadline to end the read");
  expect(result.left).toBeInstanceOf(ProviderRefusedDeferred);
  expect(result.left.message).toContain("within 20 s (timed out)");
});
