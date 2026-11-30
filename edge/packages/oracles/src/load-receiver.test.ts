import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { loopbackOrigin, receiveLocal } from "./load-receiver.ts";

const vin = "1HGCM82633A004352";

const call = {
  sentAtMs: 1000,
  ordinals: [0],
  path: "/api/dashboard/search?q=audi",
  grant: "lite" as const,
  expectedCount: 1,
  visible: 1,
  orderedVinSha256: createHash("sha256").update(vin).digest("hex"),
};

test("the disposable receiver enforces the buyer grant, count and exact returned roster", async () => {
  let receiverMs = "2.1";

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) =>
      Response.json(
        { nbHits: 1, hits: [{ vin }] },
        {
          headers: {
            "x-load-effective-grant": req.headers.get("x-load-fixture-grant") ?? "",
            "x-load-receiver-ms": receiverMs,
            "x-load-receiver-version": "test-v1",
          },
        },
      ),
  });

  try {
    const origin = server.url.origin;
    expect(await Effect.runPromise(receiveLocal(origin, call))).toMatchObject({
      version: "test-v1",
      receiverMs: 2.1,
    });
    await expect(
      Effect.runPromise(receiveLocal(origin, { ...call, expectedCount: 2 })),
    ).rejects.toThrow("count or ordered VINs");
    await expect(
      Effect.runPromise(receiveLocal(origin, { ...call, orderedVinSha256: "0".repeat(64) })),
    ).rejects.toThrow("count or ordered VINs");
    receiverMs = "9".repeat(400);
    await expect(Effect.runPromise(receiveLocal(origin, call))).rejects.toThrow("receiver timing");
  } finally {
    await server.stop(true);
  }
});

test("the receiver accepts only the bare IPv4 loopback origin and fixed buyer path", async () => {
  for (const value of [
    "https://junkyardindex.com",
    "http://127.0.0.2:1234",
    "http://127.0.0.1:1234/path",
    "http://name:secret@127.0.0.1:1234",
    "file:///tmp/input",
  ])
    expect(loopbackOrigin(value)).toBeUndefined();
  await expect(
    Effect.runPromise(receiveLocal("http://127.0.0.1:1234", { ...call, path: "//example.org/" })),
  ).rejects.toThrow("outside");
});
