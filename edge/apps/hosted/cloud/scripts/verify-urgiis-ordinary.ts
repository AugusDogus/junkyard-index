import assert from "node:assert/strict";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { ordinaryUrgiisDocument, recoverUrgiisDocument } from "../src/urgiis/ordinary.ts";
import { readNativeAttempt } from "../src/native-archive/reader.ts";
import { sha256 } from "../src/native-archive/body.ts";
import type { NativeAttempt } from "../src/native-archive/contract.ts";

export const verifyUrgiisOrdinary = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const yard = "stroud";
  const host = "host:www.rstroud.com";
  const day = new Date().toISOString().slice(0, 10);
  const runId = crypto.randomUUID();
  const stack = "cloudflare";

  const a: NativeAttempt = {
    stack,
    source: "urgiis",
    day,
    runId,
    logicalKeySha256: sha256("fixture-frontier"),
    attemptId: crypto.randomUUID(),
    method: "GET",
    url: "https://www.rstroud.com/used-parts/FORD/",
    requestBodySha256: sha256(""),
    localYards: [yard],
  };

  const blobs = new Map<string, Uint8Array>();

  const archive = {
    createIfAbsent: (key: string, bytes: Uint8Array) =>
      Effect.sync(() => {
        if (!blobs.has(key)) blobs.set(key, bytes.slice());
      }),
    readIfSize: (key: string, size: number) =>
      Effect.sync(() => {
        const bytes = blobs.get(key);

        return bytes?.length === size ? bytes : null;
      }),
  };

  yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms)
    VALUES (${host},2,0,8000,60000),('yard:stroud',2,0,8000,60000)`;
  yield* sql`INSERT INTO crawl_budget.native_host VALUES ('urgiis',${host},NULL)`;
  yield* sql`INSERT INTO crawl_budget.inventory_route VALUES ('urgiis',${yard},${host},'yard:stroud')`;
  yield* sql`INSERT INTO crawl_budget.native_route VALUES ('urgiis',${host},'GET',${sha256(a.url)},${a.requestBodySha256},ARRAY['stroud'])`;
  const body = "<html><body><script>var urgid='NC62';</script><p>native fixture</p></body></html>";
  let sends = 0;

  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      sends++;
      assert.equal(req.method, "GET");
      assert.equal(new URL(req.url).pathname, "/used-parts/FORD/");
      assert.equal(req.headers.get("cookie"), null);

      return new Response(body, { headers: { "content-type": "text/html" } });
    },
  });

  // The only real socket in this fixture is loopback. Preserve the unredirected
  // target identity reported by a platform fetch using its synthetic transport.
  const send = async (url: string, init: RequestInit) => {
    assert.equal(url, a.url);
    assert.equal(init.redirect, "manual");
    const response = await fetch(new URL(new URL(url).pathname, origin.url), init);

    return Object.defineProperty(new Response(response.body, response), "url", { value: url });
  };

  try {
    assert.equal((yield* ordinaryUrgiisDocument(a, archive, null, send)).status, 409);
    const owner = "ownership/urgiis/v1/" + day + "/" + yard;
    blobs.set(owner, Buffer.from(JSON.stringify({ day, runId, yard, stack })));
    assert.equal(
      (yield* ordinaryUrgiisDocument({ ...a, runId: crypto.randomUUID() }, archive, null, send))
        .status,
      409,
    );
    assert.equal(
      (yield* ordinaryUrgiisDocument({ ...a, url: a.url + "UNKNOWN" }, archive, null, send)).status,
      409,
    );
    yield* sql`UPDATE crawl_budget.scope SET daily_limit=173 WHERE id=${host}`;
    assert.equal((yield* ordinaryUrgiisDocument(a, archive, null, send)).status, 409);
    yield* sql`UPDATE crawl_budget.scope SET daily_limit=2 WHERE id=${host}`;
    assert.equal(sends, 0);
    assert.equal((yield* ordinaryUrgiisDocument(a, archive, null, send)).status, 200);
    assert.equal((yield* ordinaryUrgiisDocument(a, archive, null, send)).status, 409);
    const recovered = yield* recoverUrgiisDocument(a, archive);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.headers["x-urgiis-sha256"], sha256(body));
    assert.equal(
      (yield* recoverUrgiisDocument({ ...a, logicalKeySha256: sha256("loser") }, archive)).status,
      409,
    );
    assert.equal(sends, 1);
    const doc = yield* readNativeAttempt(a, archive);
    assert.ok(doc.kind === "document");
    assert.equal(Buffer.from(doc.bytes).toString(), body);

    const rows =
      yield* sql`SELECT used FROM crawl_budget.scope WHERE id IN (${host},'yard:stroud')`;

    assert.deepEqual(
      rows.map((row) => row.used),
      [1, 1],
    );
    yield* Effect.logInfo(
      "Stroud ordinary fixture: one loopback GET, one debit per scope, one immutable recovery; unknown owner, budget, target and loser held.",
    );
  } finally {
    yield* Effect.promise(() => origin.stop(true));
  }
});
