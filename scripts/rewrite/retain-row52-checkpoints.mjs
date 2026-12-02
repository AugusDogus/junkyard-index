// Operator-only archive reads. No URL from a retained checkpoint is fetched.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { get } from "@vercel/blob";
import { retainDay } from "./row52-checkpoint-custody.mjs";

const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const bucket = process.env.ROW52_RECEIPTS_BUCKET;
const token = process.env.CLOUDFLARE_API_TOKEN;
async function cloudflare(path, body) {
  const response = await fetch(
    "https://api.cloudflare.com/client/v4/accounts/" + account + path,
    {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    },
  );
  if (!response.ok)
    throw Error(
      "Cloudflare archive authorization returned HTTP " + response.status,
    );
  const packet = await response.json();
  assert(packet.success, "Cloudflare archive authorization failed");
  return packet.result;
}

async function bounded(stream, length, limit) {
  const reader = stream.getReader(),
    parts = [];
  let size = 0;
  try {
    assert(
      Number.isSafeInteger(length) && length > 0 && length <= limit,
      "Invalid archive object length",
    );
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      assert(size <= length, "Archive stream exceeded its declared size");
      parts.push(value);
    }
    assert.equal(size, length, "Incomplete archive object");
    return Buffer.concat(parts, size);
  } finally {
    await reader.cancel();
  }
}

async function openRun(day, run) {
  const prefix = "archive/observed/row52/" + day + "/" + run + "/";
  const blobPrefix = "row52-native/v1/" + day + "/" + run + "/";
  const parent = await cloudflare("/tokens/verify");
  assert.equal(parent.status, "active");
  const session = await cloudflare("/r2/temp-access-credentials", {
    bucket,
    parentAccessKeyId: parent.id,
    permission: "object-read-only",
    ttlSeconds: 3600,
    prefixes: [prefix],
  });
  assert(
    session.accessKeyId && session.secretAccessKey && session.sessionToken,
    "Incomplete archive session",
  );
  const store = new Bun.S3Client({
    bucket,
    endpoint: "https://" + account + ".r2.cloudflarestorage.com",
    region: "auto",
    accessKeyId: session.accessKeyId,
    secretAccessKey: session.secretAccessKey,
    sessionToken: session.sessionToken,
  });
  return {
    async checkpoint(path, limit) {
      assert(path.startsWith(blobPrefix));
      const object = await get(path, {
        access: "private",
        useCache: false,
        token: process.env.BLOB_READ_WRITE_TOKEN,
        headers: { "accept-encoding": "identity" },
      });
      if (
        !object ||
        object.statusCode !== 200 ||
        object.blob.pathname !== path
      ) {
        await object?.stream?.cancel();
        throw Error("Missing or mismatched private Row52 checkpoint");
      }
      return bounded(object.stream, object.blob.size, limit);
    },
    async body(key, size) {
      assert(key.startsWith(prefix));
      const file = store.file(key);
      assert.equal(
        (await file.stat()).size,
        size,
        "R2 object size disagrees with the observation",
      );
      return bounded(file.stream(), size, size);
    },
  };
}

if (import.meta.main) {
  const [day, root] = process.argv.slice(2);
  assert(
    /^[a-f0-9]{32}$/.test(account) &&
      /^junkyard-index-rewrite-crawlreceipts-parallel-[a-z0-9]+$/.test(bucket),
  );
  assert(
    token && process.env.BLOB_READ_WRITE_TOKEN,
    "Missing operator archive bindings",
  );
  const [ordinary, ledger] = await Promise.all(
    ["ordinary", "ledger"].map((name) => readFile(join(root, name + ".json"))),
  );
  const receipts = await retainDay(
    day,
    ordinary,
    ledger,
    join(root, "accepted-checkpoints"),
    openRun,
  );
  console.log(JSON.stringify(receipts));
}
