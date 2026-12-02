import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pullapartRequest } from "@junkyard-index/crawlers/pullapart-request";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { archivePullapartDocument, pullapartDocument } from "../src/pullapart/document.ts";
import { requestHash, type ReceiptBucket } from "../src/pullapart/receipt.ts";

// Persist the exact body and custom metadata separately, as R2 does. Opening a fresh
// facade catches accidental reliance on process-local state during archive replay.
function directoryBucket(root: string): ReceiptBucket {
  return {
    get: (key) =>
      Effect.sync(() => {
        const file = join(root, key);

        if (!existsSync(file)) return null;
        const metadata = file + ".metadata";

        const customMetadata = existsSync(metadata)
          ? { receipt: readFileSync(metadata, "utf8") }
          : {};

        return {
          size: statSync(file).size,
          customMetadata,
          text: () => Effect.sync(() => readFileSync(file, "utf8")),
          bytes: () => Effect.sync(() => readFileSync(file)),
        };
      }),
    put: (key, value, options) =>
      Effect.sync(() => {
        assert.equal(options.onlyIf.etagDoesNotMatch, "*");
        const file = join(root, key);
        mkdirSync(dirname(file), { recursive: true });

        try {
          writeFileSync(file, value, { flag: "wx" });
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "EEXIST") return null;
          throw error;
        }

        if (options.customMetadata)
          writeFileSync(file + ".metadata", options.customMetadata.receipt, { flag: "wx" });

        return { key };
      }),
  };
}

export const verifyPullapartReceipts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const day = new Date().toISOString().slice(0, 10);

  const request = pullapartRequest.search(9, 8),
    other = pullapartRequest.search(9, 81);

  const host = "host:" + new URL(request.url).hostname;
  const root = mkdtempSync(join(tmpdir(), "jyi-pullapart-receipts-"));
  const prefix = join(root, "live", "pullapart", day, requestHash(day, request));

  const body = join(prefix, "response"),
    meta = body + ".metadata",
    seal = join(prefix, "closed");

  const src = { request, status: 200, body: "[]" };
  const original = globalThis.fetch;
  let sent = 0;

  try {
    globalThis.fetch = Object.assign(async (url: RequestInfo | URL, options?: RequestInit) => {
      assert.equal(url, request.url);
      assert.equal(options?.method, "POST");
      assert.equal(options.body, request.body);
      sent++;

      return Response.json([]);
    }, original);
    yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms)
       VALUES (${host},3,0,1,1000),('yard:storage-fixture',3,0,1,1000)`;
    yield* sql`INSERT INTO crawl_budget.inventory_route VALUES('pullapart','9',${host},'yard:storage-fixture')`;
    const capture = () => pullapartDocument(directoryBucket(root), day, "live", request);
    const archive = () => archivePullapartDocument(directoryBucket(root), day, request);
    assert.equal(yield* Effect.isFailure(archive()), true);
    assert.deepEqual(yield* capture(), src);
    assert.deepEqual(yield* archive(), src);
    assert.deepEqual(yield* capture(), src);
    assert.deepEqual(yield* pullapartDocument(directoryBucket(root), day, "archive", request), src);
    assert.equal(
      yield* Effect.isFailure(archivePullapartDocument(directoryBucket(root), day, other)),
      true,
    );
    unlinkSync(seal);
    assert.match((yield* Effect.flip(archive())).message, /closed shared-budget attempt/);
    assert.deepEqual(yield* capture(), src);
    const metadata = readFileSync(meta, "utf8");
    const substituted = metadata.replace(JSON.stringify(request), JSON.stringify(other));
    assert.notEqual(substituted, metadata);
    writeFileSync(meta, substituted);
    assert.match((yield* Effect.flip(archive())).message, /differs from its receipt/);
    writeFileSync(meta, metadata);
    writeFileSync(body, "{}");
    assert.match((yield* Effect.flip(archive())).message, /differs from its receipt/);
    writeFileSync(body, "[]");
    assert.deepEqual(yield* archive(), src);
    assert.equal(sent, 1);

    const count =
      yield* sql`SELECT count(*)::int AS charges,count(finished_at)::int AS closed FROM crawl_budget.attempt WHERE yard_scope='yard:storage-fixture'`;

    assert.deepEqual(count, [{ charges: 1, closed: 1 }]);
    yield* sql`DELETE FROM crawl_budget.attempt WHERE yard_scope='yard:storage-fixture'`;
    yield* sql`DELETE FROM crawl_budget.inventory_route WHERE yard_scope='yard:storage-fixture'`;
    yield* sql`DELETE FROM crawl_budget.scope WHERE id IN (${host},'yard:storage-fixture')`;
    console.log(
      JSON.stringify({
        captured: 1,
        charged: 1,
        closed: 1,
        rejectedMissingSeal: 1,
        rejectedChangedRequest: 1,
        rejectedChangedBody: 1,
      }),
    );
  } finally {
    globalThis.fetch = original;
    rmSync(root, { recursive: true, force: true });
  }
});
