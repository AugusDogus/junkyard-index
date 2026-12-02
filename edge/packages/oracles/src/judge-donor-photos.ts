import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { compiledWorker } from "./dashboard-rollout-fixture.ts";

const [cloud, jpeg, png] = process.argv.slice(2);

if (!cloud || !jpeg || !png)
  throw new Error("Pass the compiled cloud directory, one JPEG and one PNG.");

const code = await compiledWorker(resolve(cloud), "Marketing");
const key = randomBytes(32).toString("hex");

const mf = new Miniflare(
  convertV4MiniflareOptions({
    cf: false,
    workers: [
      {
        ...code,
        name: "reader",
        bindings: { PARALLEL_ORACLE_KEY: key, JUNKYARD_READ_INGRESS: "production" },
        r2Buckets: { DonorPhotos: "photos", DashboardAssets: "assets" },
        serviceBindings: Object.fromEntries(
          ["ASSETS", "Account", "Api", "Dashboard"].map((name) => [
            name,
            () => new Response(null, { status: 503 }),
          ]),
        ),
      },
    ],
  }),
);

try {
  const reader = await mf.getWorker("reader");
  const bucket = await mf.getR2Bucket("DonorPhotos", "reader");

  for (const [path, type] of [
    [jpeg, "image/jpeg"],
    [png, "image/png"],
  ] as const) {
    const bytes = await readFile(path);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const url = "https://junkyardindex.com/api/inventory-photos/" + hash;
    const privateUrl = url.replace("junkyardindex.com", "private.test");
    const object = "donor-photos/" + hash;
    const etag = '"' + hash + '"';

    const store = (data: Buffer, contentType: string) =>
      bucket.put(object, data, { httpMetadata: { contentType } });

    assert.equal((await reader.fetch(url)).status, 404);
    await store(bytes, type);

    for (const method of ["HEAD", "GET"]) {
      const r = await reader.fetch(url, { method });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("content-type"), type);
      assert.equal(r.headers.get("etag"), etag);
      assert.equal(r.headers.get("content-length"), String(bytes.length));
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.equal(r.headers.get("cache-control"), "public, max-age=31536000, immutable");
      assert.deepEqual(
        Buffer.from(await r.arrayBuffer()),
        method === "HEAD" ? Buffer.alloc(0) : bytes,
      );

      const range = await reader.fetch(url, {
        method,
        headers: { range: "bytes=0-7", "if-range": etag },
      });

      assert.equal(range.status, 206);
      assert.equal(range.headers.get("content-range"), "bytes 0-7/" + bytes.length);
      assert.equal(range.headers.get("content-length"), "8");
      assert.deepEqual(
        Buffer.from(await range.arrayBuffer()),
        method === "HEAD" ? Buffer.alloc(0) : bytes.subarray(0, 8),
      );
    }

    for (const tag of [etag, "*", '"other", W/' + etag]) {
      const r = await reader.fetch(url, { headers: { "if-none-match": tag } });
      assert.equal(r.status, 304);
      assert.equal(r.headers.get("etag"), etag);
      assert.equal((await r.arrayBuffer()).byteLength, 0);
    }

    assert.equal((await reader.fetch(url, { headers: { "if-match": '"other"' } })).status, 412);
    assert.equal(
      (await reader.fetch(url, { headers: { range: "bytes=0-7", "if-range": '"other"' } })).status,
      200,
    );
    assert.equal((await reader.fetch(url, { headers: { range: "bytes=0-1,3-6" } })).status, 200);
    const suffix = await reader.fetch(url, { headers: { range: "bytes=-7" } });
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), bytes.subarray(-7));

    for (const range of ["bytes=-0", "bytes=6-3", "bytes=invalid", "bytes=" + bytes.length + "-"]) {
      const r = await reader.fetch(url, { headers: { range } });
      assert.equal(r.status, 416);
      assert.match(r.headers.get("content-type") ?? "", /^text\/plain/u);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.equal(r.headers.get("content-range"), "bytes */" + bytes.length);
    }

    assert.equal((await reader.fetch(url, { method: "POST" })).status, 405);
    assert.equal((await reader.fetch(url + "x")).status, 404);
    assert.equal((await reader.fetch(privateUrl)).status, 401);

    const privateRead = await reader.fetch(privateUrl, {
      headers: { authorization: "Bearer " + key },
    });

    assert.equal(privateRead.status, 200);
    assert.equal(privateRead.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(Buffer.from(await privateRead.arrayBuffer()), bytes);

    for (const [badBytes, badType] of [
      [bytes.subarray(1), type],
      [bytes, "text/html"],
      [bytes, type === "image/png" ? "image/jpeg" : "image/png"],
    ] as const) {
      await store(badBytes, badType);
      const r = await reader.fetch(url);
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("retry-after"), "60");
      assert.equal(r.headers.get("cache-control"), "no-store");
      assert.equal((await r.arrayBuffer()).byteLength, 0);
    }
  }

  console.log("Preserved JPEG and PNG responses verified on workerd.");
} finally {
  await mf.dispose();
}
