import { strict as assert } from "node:assert";
import { Effect, Exit } from "effect";
import { SqlClient } from "effect/sql";
import { admit, finish } from "../src/crawl-budget/authority.ts";
import { createNativeDocument } from "../src/migrations/native-document.ts";
import { sha256 } from "../src/native-archive/body.ts";
import { provenance, type NativeAttempt } from "../src/native-archive/contract.ts";
import {
  privateObservations,
  readObservedAttempt,
  type Observation,
} from "../src/native-archive/observation.ts";
import { readNativeArchive } from "../src/native-archive/read.ts";
import { storeNativeDocument } from "../src/native-archive/store.ts";

export const verifyNativeArchive = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* createNativeDocument;
  const time = Date.parse("2026-12-02T09:00:00Z");
  const clock = Effect.succeed(time);

  const a: NativeAttempt = {
    stack: "cloudflare",
    source: "pullapart",
    day: "2026-12-02",
    runId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    logicalKeySha256: sha256("vehicle-search"),
    method: "POST",
    url: "https://inventoryservice.pullapart.com/Vehicle/Search",
    requestBodySha256: sha256('{"Locations":[7],"MakeID":1,"Models":[],"Years":[]}'),
    localYards: ["7"],
  };

  const host = "host:inventoryservice.pullapart.com";
  yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms)
    VALUES (${host},10,1,1,2),('yard:archive-fixture',10,1,1,2)`;
  yield* sql`INSERT INTO crawl_budget.native_host VALUES ('pullapart',${host},NULL)`;
  yield* sql`INSERT INTO crawl_budget.inventory_route VALUES ('pullapart','7',${host},'yard:archive-fixture')`;
  yield* sql`INSERT INTO crawl_budget.native_route VALUES ('pullapart',${host},'POST',${sha256(a.url)},${a.requestBodySha256},ARRAY['7'])`;

  const grant = yield* admit(
    a.stack,
    {
      id: a.attemptId,
      source: a.source,
      destination: {
        kind: "group",
        url: new URL(a.url),
        method: a.method,
        localYards: a.localYards,
      },
      native: {
        runId: a.runId,
        logicalKeySha256: a.logicalKeySha256,
        requestBodySha256: a.requestBodySha256,
      },
    },
    clock,
  );

  assert.equal(grant.decision, "send");
  const bytes = new TextEncoder().encode('{"vehicles":[]}');
  const blobs = new Map<string, Uint8Array>();

  const bucket = {
    createIfAbsent: (key: string, value: Uint8Array) =>
      Effect.sync(() => {
        if (!blobs.has(key)) blobs.set(key, value.slice());
      }),
    readIfSize: (key: string, size: number) =>
      Effect.sync(() => {
        const b = blobs.get(key);

        return b?.length === size ? b : null;
      }),
  };

  const r = { status: 200, contentType: "application/json", sha256: sha256(bytes) };
  assert.equal(
    yield* storeNativeDocument({ ...a, requestBodySha256: sha256("other") }, r, bytes, bucket),
    409,
  );
  assert.equal(yield* storeNativeDocument(a, r, bytes, bucket), 204);
  assert.ok(
    Exit.isFailure(yield* Effect.exit(readNativeArchive({ kind: "admitted", attempt: a }, bucket))),
  );
  yield* finish(
    a.stack,
    {
      id: a.attemptId,
      outcome: { kind: "response", challenge: false, retryAfter: null, status: 200 },
    },
    clock,
  );
  const got = yield* readNativeArchive({ kind: "admitted", attempt: a }, bucket);
  assert.ok(got.kind === "document");
  assert.deepEqual(got.bytes, bytes);
  assert.equal(got.requestBodySha256, a.requestBodySha256);
  assert.equal(got.runId, a.runId);
  assert.equal(yield* storeNativeDocument(a, r, bytes, bucket), 409);
  const store = yield* privateObservations;

  const identity = provenance({
    ...a,
    attemptId: crypto.randomUUID(),
    method: "GET",
    stack: "vercel",
    url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/7/1/2",
    requestBodySha256: sha256(""),
  });

  const negative: Observation = {
    identity,
    witness: {
      sentAt: time,
      receivedAt: time,
      finishedAt: time,
      outcome: { kind: "negative", status: 404 },
    },
  };

  const results = yield* Effect.all([store.save(negative), store.save(negative)], {
    concurrency: 2,
  });

  assert.deepEqual(results, [true, true]);
  assert.equal(
    yield* store.save({ ...negative, identity: { ...identity, runId: crypto.randomUUID() } }),
    false,
  );
  const missing = yield* readNativeArchive({ kind: "observed", identity }, bucket);
  assert.equal(missing.kind, "negative");
  assert.equal(missing.requestBodySha256, identity.requestBodySha256);
  assert.equal(missing.runId, identity.runId);
  assert.ok(
    Exit.isFailure(
      yield* Effect.exit(
        readObservedAttempt({ ...identity, targetSha256: sha256("other") }, store, bucket),
      ),
    ),
  );
  assert.equal(
    (yield* sql`SELECT 1 FROM crawl_budget.attempt WHERE id=${identity.attemptId}`).length,
    0,
  );
});
