import { expect, spyOn, test } from "bun:test";
import { brotliCompressSync } from "node:zlib";
import * as undici from "undici";
import { privateStageStore } from "../../scripts/rewrite/archive-search-hour-stages";
import { sourceStagePath } from "./search-hour-blob";

const path = sourceStagePath({ kind: "buyer", index: 0 }, "redis");
const bytes = Buffer.from(JSON.stringify({ sample: "synthetic".repeat(400) }));
const compressed = new Uint8Array(brotliCompressSync(bytes));
const etag = '"fixture"';

async function readFixture(respond: (request: Request) => Response) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: respond });
  const realFetch = undici.fetch;
  // Route the SDK's GET through a real loopback socket with its original headers.
  const redirect = spyOn(undici, "fetch").mockImplementation((_url, init) =>
    realFetch(server.url, init),
  );
  try {
    return await privateStageStore("vercel_blob_rw_fixture_synthetic").read(
      path,
    );
  } finally {
    redirect.mockRestore();
    await server.stop(true);
  }
}

test("archives exact JSON bytes and the strong ETag from a compression-negotiating Blob origin", async () => {
  const copy = await readFixture((request) => {
    const headers = new Headers({ "content-type": "application/json", etag });
    if (request.headers.get("accept-encoding") === "identity") {
      headers.set("content-length", String(bytes.length));
      return new Response(bytes, { headers });
    }
    headers.set("content-encoding", "br");
    headers.set("etag", "W/" + etag);
    return new Response(new Blob([compressed]).stream(), {
      headers,
    });
  });
  expect(copy).toEqual({ bytes, etag });
});

test("rejects a partial Blob even when its bytes form a complete JSON object", async () => {
  await expect(
    readFixture(
      () =>
        new Response(bytes, {
          status: 206,
          headers: {
            "content-type": "application/json",
            "content-range": `bytes 0-${bytes.length - 1}/${bytes.length + 1}`,
            "content-length": String(bytes.length),
            etag,
          },
        }),
    ),
  ).rejects.toThrow("representation");
});

test("rejects a compressed Blob when the origin ignores identity negotiation", async () => {
  await expect(
    readFixture(
      () =>
        new Response(compressed, {
          headers: {
            "content-type": "application/json",
            "content-encoding": "br",
            "content-length": String(compressed.length),
            etag,
          },
        }),
    ),
  ).rejects.toThrow("representation");
});
