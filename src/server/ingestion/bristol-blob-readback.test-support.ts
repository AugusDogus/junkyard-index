import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { brotliCompressSync } from "node:zlib";
import { get, list } from "@vercel/blob";
import { bristolStepPrefix } from "./bristol-delivery-receipt";
import { captureBristolDeliveries } from "./bristol-delivery-store";

const rejected = ["replaced", "short", "long", "ignores-identity"] as const;
type ResponseMode = "default" | "match" | (typeof rejected)[number];

const step = { runId: "fixture", stepId: "chunk", attempt: 1 };
const prefix = bristolStepPrefix(step);
const pathname = prefix + "11111111-1111-4111-8111-111111111111/plan.json";
const bytes = Buffer.from(JSON.stringify({ kind: "plan", batches: [] }));
const etag = '"bristol-fixture"';
const requests: [ResponseMode, boolean][] = [];
let mode: ResponseMode = "default";

const server = createServer((req, res) => {
  if (req.method !== "GET" || req.headers.authorization !== "Bearer fixture") {
    res.writeHead(401).end();
    return;
  }

  const url = new URL(req.url ?? "", origin);
  if (url.pathname === "/" && url.searchParams.get("prefix") === prefix) {
    const metadata = {
      pathname,
      size: bytes.length,
      etag,
      url: origin + "/" + pathname,
      downloadUrl: origin + "/" + pathname,
      uploadedAt: "2026-01-01T00:00:00Z",
    };
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ blobs: [metadata], hasMore: false }));
    return;
  }
  if (url.pathname !== "/" + pathname || url.search !== "?cache=0") {
    res.writeHead(404).end();
    return;
  }

  const identity = req.headers["accept-encoding"] === "identity";
  requests.push([mode, identity]);
  if (!identity || mode === "ignores-identity") {
    res.writeHead(200, {
      "content-type": "application/json",
      "content-encoding": "br",
      "transfer-encoding": "chunked",
      etag: "W/" + etag,
    });
    res.end(brotliCompressSync(bytes));
    return;
  }

  let body = bytes;
  if (mode === "short") body = bytes.subarray(0, bytes.length - 1);
  if (mode === "long") body = Buffer.concat([bytes, Buffer.from(" ")]);
  res.writeHead(200, {
    "content-type": "application/json",
    "content-length": body.length,
    etag: mode === "replaced" ? '"changed"' : etag,
  });
  res.end(body);
});

server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert(
  address && typeof address !== "string" && address.address === "127.0.0.1",
);
const origin = "http://127.0.0.1:" + address.port;
process.env.VERCEL_BLOB_API_URL = origin;

const observed: [number, string, string | null][] = [];
const read: typeof get = async (path, options) => {
  assert.equal(path, pathname);
  // Dropping negotiation in the control reproduces the original SDK read.
  const forwarded = mode === "default" ? { ...options, headers: {} } : options;
  const result = await get(origin + "/" + pathname, forwarded);
  assert(result);
  assert.equal(result.statusCode, 200);
  observed.push([
    result.blob.size,
    result.blob.etag,
    result.headers.get("content-encoding"),
  ]);
  return result;
};
const capture = () =>
  captureBristolDeliveries([step], "fixture", { get: read, list });

try {
  await assert.rejects(capture);
  assert.deepEqual(observed.at(-1), [0, "W/" + etag, "br"]);

  mode = "match";
  const result = await capture();
  assert.deepEqual(observed.at(-1), [bytes.length, etag, null]);
  assert.deepEqual(result.deliveries, { reports: [], failedReportIds: [] });
  const restored = result.files.get(pathname);
  assert(restored);
  assert.deepEqual(Buffer.from(restored), bytes);

  for (mode of rejected) await assert.rejects(capture);
  assert.deepEqual(requests, [
    ["default", false],
    ["match", true],
    ["replaced", true],
    ["short", true],
    ["long", true],
    ["ignores-identity", true],
  ]);
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
