import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { z } from "zod";
import { streamAlshnedInventoryWithRequestGate } from "../../src/server/ingestion/alshned-connector";
import { AlshnedCursor } from "../../src/server/ingestion/alshned-cursor";
import { BristolRun } from "../../src/server/ingestion/bristol-run";

const archive = process.argv[2];
if (!archive)
  throw new Error(
    "Pass the private Bristol archive containing manifest.json, expected.json and bodies/.",
  );
const manifest = z
  .array(
    z.object({
      name: z.string().regex(/^[a-z0-9-]+$/),
      url: z.string().url(),
      bytes: z.number().int().positive(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  )
  .nonempty()
  .parse(JSON.parse(await readFile(join(archive, "manifest.json"), "utf8")));
const golden: unknown = JSON.parse(
  await readFile(join(archive, "expected.json"), "utf8"),
);
const run = { day: "2026-11-15", runId: randomUUID() };
const requests: number[] = [];
const demand = BristolRun.extend({
  ordinal: z.number().int().nonnegative(),
  url: z.string().url(),
});
const original = globalThis.fetch;
const worker =
  "https://junkyard-index-rewrite-crawlbu-archive.augusdogus.workers.dev";
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (
      request.method !== "POST" ||
      new URL(request.url).pathname !== "/v1/vercel/bristol/document"
    )
      return new Response(null, { status: 404 });
    const read = demand.parse(await request.json());
    const row = manifest[read.ordinal];
    if (
      read.day !== run.day ||
      read.runId !== run.runId ||
      !row ||
      row.url !== read.url
    )
      return new Response(null, { status: 409 });
    const bytes = await readFile(join(archive, "bodies", row.name + ".html"));
    assert.equal(bytes.length, row.bytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), row.sha256);
    requests.push(read.ordinal);
    return new Response(Uint8Array.from(bytes), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(row.bytes),
        "x-bristol-attempt": randomUUID(),
        "x-bristol-url": row.url,
        "x-bristol-ordinal": String(read.ordinal),
        "x-bristol-day": run.day,
        "x-bristol-run": run.runId,
        "x-bristol-sha256": row.sha256,
      },
    });
  },
});
try {
  process.env.CRAWL_BUDGET_ORIGIN = worker;
  process.env.CRAWL_BUDGET_VERCEL_KEY = "0".repeat(64);
  process.env.BRISTOL_CRAWL_MODE = "paired";
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), worker + "/v1/vercel/bristol/document");
      return original(new URL("/v1/vercel/bristol/document", server.url), init);
    },
    { preconnect: original.preconnect },
  );
  let cursor = AlshnedCursor.initial;
  const vehicles: unknown[] = [],
    yards: unknown[] = [];
  for (let chunk = 0; chunk < manifest.length; chunk++) {
    const result = await Effect.runPromise(
      streamAlshnedInventoryWithRequestGate(
        {
          durableRun: run,
          startCursor: cursor,
          maxPages: 5,
          onBatch: (batch) =>
            Effect.sync(() => {
              vehicles.push(...batch);
            }),
          onYards: (batch) =>
            Effect.sync(() => {
              yards.push(...batch);
            }),
        },
        (request) => request,
      ),
    );
    cursor = AlshnedCursor.parse(JSON.parse(JSON.stringify(result.cursor)));
    if (result.status === "paused") {
      assert.equal(vehicles.length, 0);
      assert.equal(yards.length, 0);
      continue;
    }
    assert.deepEqual(
      requests,
      manifest.map((_, index) => index),
    );
    assert.deepEqual(
      JSON.parse(
        JSON.stringify({
          vehicles,
          yards,
          accounting: result.accounting,
          observedVins: result.observedVins,
        }),
      ),
      golden,
    );
    console.log(
      JSON.stringify({
        chunks: chunk + 1,
        ordinals: requests.length,
        observedVins: result.observedVins.length,
        vehicles: vehicles.length,
        yards: yards.length,
        bytes: manifest.reduce((n, r) => n + r.bytes, 0),
      }),
    );
    break;
  }
  assert.equal(cursor.phase, "complete");
} finally {
  globalThis.fetch = original;
  await server.stop(true);
}
