import assert from "node:assert/strict";
import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { URGIIS_TENANTS } from "@junkyard-index/crawlers/urgiis-tenant";
import { admit, finish } from "../src/crawl-budget/authority.ts";
import { sha256 } from "../src/native-archive/body.ts";
import { storeNativeDocument } from "../src/native-archive/store.ts";
import {
  chunkKey,
  urgiisFrontier,
  type receiptChunk,
  type publishedUrgiis,
} from "../src/urgiis/chunk.ts";
import { closeUrgiisOrigin } from "../src/urgiis/close.ts";

// An elapsed synthetic date in disposable PostgreSQL. No supplier access or live-day receipt.
export const verifyUrgiisClose = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const site = URGIIS_TENANTS.chucks;

  const yard = site.yard.code,
    stack = "cloudflare",
    day = "2020-01-02",
    runId = crypto.randomUUID();

  const host = "host:" + new URL(site.origin).hostname,
    local = "yard:" + yard;

  const start = Date.parse(day + "T08:00:00Z");
  yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms)
    VALUES (${host},157,0,3500,60000),(${local},157,0,3500,60000)`;
  yield* sql`INSERT INTO crawl_budget.native_host VALUES ('urgiis',${host},NULL)`;
  yield* sql`INSERT INTO crawl_budget.inventory_route VALUES ('urgiis',${yard},${host},${local})`;
  const blobs = new Map<string, Uint8Array>();

  const archive = {
    createIfAbsent: (key: string, bytes: Uint8Array) =>
      Effect.sync(() => {
        if (!blobs.has(key)) blobs.set(key, bytes.slice());
      }),
    readIfSize: (key: string, size: number) =>
      Effect.sync(() => {
        const b = blobs.get(key);

        return b?.length === size ? b : null;
      }),
  };

  blobs.set(
    "ownership/urgiis/v1/" + day + "/" + yard,
    Buffer.from(JSON.stringify({ day, runId, yard, stack })),
  );

  const menu = "/parts/FORD/",
    model = menu + "ESCAPE/";

  const makes =
    '<div id="iiscont"><div class="iisMakesMenu"><a href="' +
    menu +
    '">Ford<span class="badge">1</span></a></div></div>';

  const models =
    '<div id="iiscont"><div id="menumodellist"><a href="' +
    model +
    '">Escape<span class="badge">1</span></a></div></div>';

  const owner = site.ownerClaims.join(" ");

  const pages = [
    [site.ownerPath, owner],
    [site.makesPath, makes],
    [site.arrivalsPath, '<div id="inquireModal"></div>'],
    [menu, models],
    [site.ownerPath, owner],
    [site.makesPath, makes],
    [menu, models],
  ] as const;

  const report = crypto.randomUUID();

  const completed = Object.values(URGIIS_TENANTS).map((t) =>
    t.code === site.code
      ? { code: t.code, accepted: site.minimumInventory }
      : { code: t.code, blocked: "fixture" },
  );

  const attempts: Array<(typeof receiptChunk.Type)["attempts"][number]> = [];

  for (const [i, [path, content]] of pages.entries()) {
    const url = site.origin + path;

    const bytes = Buffer.from(
      "<html><head><title>Latest Arrivals</title><script>var urgid='PP42';</script></head><body>" +
        content +
        "</body></html>",
    );

    const a = {
      source: "urgiis",
      day,
      stack,
      runId,
      method: "GET",
      url,
      ...urgiisFrontier(runId, "e1-1", i, yard, url),
      requestBodySha256: sha256(""),
      localYards: [yard],
    } as const;

    yield* sql`INSERT INTO crawl_budget.native_route VALUES ('urgiis',${host},'GET',${sha256(url)},${sha256("")},ARRAY[${yard}]) ON CONFLICT DO NOTHING`;
    const at = start + i * 4000;

    const grant = yield* admit(
      stack,
      {
        id: a.attemptId,
        source: "urgiis",
        destination: { kind: "group", method: "GET", url: new URL(url), localYards: [yard] },
        native: {
          runId,
          logicalKeySha256: a.logicalKeySha256,
          requestBodySha256: a.requestBodySha256,
        },
      },
      Effect.succeed(at),
      day,
    );

    assert.equal(grant.decision, "send");
    const hash = sha256(bytes);
    assert.equal(
      yield* storeNativeDocument(
        a,
        { status: 200, contentType: "text/html", sha256: hash },
        bytes,
        archive,
      ),
      204,
    );
    assert.ok(
      yield* finish(
        stack,
        {
          id: a.attemptId,
          outcome: { kind: "response", status: 200, retryAfter: null, challenge: false },
        },
        Effect.succeed(at + 100),
      ),
    );
    attempts.push({
      stack,
      day,
      url,
      attemptId: a.attemptId,
      logicalKeySha256: a.logicalKeySha256,
      position: i,
      yard,
      status: 200,
      sha256: hash,
    });
  }

  const chunks = Buffer.from(
    JSON.stringify({
      version: 1,
      runId,
      schedule: day,
      senders: { [yard]: stack },
      seed: {
        path: "ingestion-runs/" + crypto.randomUUID() + "/urgiis/checkpoint-state/baseline.gz",
        stateHash: "b",
      },
      before: "e1-1",
      after: "e1-2",
      beforeState: null,
      afterState: "c",
      runKind: "incremental",
      phase: "complete",
      completed,
      reportIds: [report],
      attempts,
    }),
  );

  const ref = { sha256: sha256(chunks), size: chunks.length };
  blobs.set(chunkKey(runId, ref.sha256), chunks);

  const fresh = sha256(
    JSON.stringify([JSON.stringify([site.origin + site.arrivalsPath, sha256("[]")])]),
  );

  const root: typeof publishedUrgiis.Type = {
    version: 1,
    runId,
    schedule: day,
    startedAt: start,
    completedAt: start + 30000,
    publishedAt: start + 60000,
    initial: "e1-1",
    terminal: "e1-2",
    stateHash: "c",
    censusSha256: sha256("test census"),
    freshPages: { [yard]: fresh },
    completed,
    refs: [ref],
  };

  const close = (r = root, sends = 0, reports = [report]) =>
    closeUrgiisOrigin(r, yard, sends, new Set(reports), archive);

  assert.equal((yield* close()).workerSends, 7);

  for (const bad of [
    close(root, 1),
    close(root, 0, []),
    close({ ...root, terminal: "e1-3" }),
    close({ ...root, freshPages: {} }),
    close({ ...root, publishedAt: start + 86400000 }),
  ])
    assert.ok(Result.isFailure(yield* Effect.result(bad)));
  yield* sql`INSERT INTO crawl_budget.attempt(id,stack,host_scope,yard_scope,admitted_at) VALUES(${crypto.randomUUID()},'vercel',${host},${local},${new Date(start + 40000).toISOString()}::timestamptz)`;
  assert.ok(Result.isFailure(yield* Effect.result(close())));
  yield* Effect.logInfo(
    "Synthetic closed UTC day: seven winning Worker receipts; extra debit, wrong physical count, missing report, wrong cursor or census, and late publication withheld.",
  );
});
