import { strict as assert } from "node:assert";
import { TulsaControlUrls } from "@junkyard-index/crawlers/tulsa-transcript";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { sha256, type NativeArchive } from "../src/native-archive/body.ts";
import { admitTulsaFallback, finish } from "../src/crawl-budget/authority.ts";
import { tulsaLogicalKey } from "../src/tulsa/native-identity.ts";
import { tulsaDocument } from "../src/tulsa/document.ts";

export const verifyTulsaAcquisition = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const day = "2026-11-18",
    runId = crypto.randomUUID();

  const start = Date.parse(day + "T07:00:00Z");
  let now = start;
  const clock = Effect.sync(() => now);
  const ordinary = { side: "vercel", runId } as const;
  const worker = { side: "cloudflare", startedAt: start, runId } as const;
  const objects = new Map<string, Uint8Array>();

  const archive: NativeArchive<never> = {
    createIfAbsent: (id, bytes) =>
      Effect.sync(() => {
        if (!objects.has(id)) objects.set(id, bytes.slice());
      }),
    readIfSize: (id, size) =>
      Effect.sync(() => {
        const bytes = objects.get(id);

        return bytes?.length === size ? bytes : null;
      }),
  };

  const calls: string[] = [];

  const origin = {
    wall: () => now,
    mono: () => now - start,
    send: async (url: string, init: RequestInit) => {
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "manual");
      calls.push(url);
      now += 20;

      return new Response("owned response " + calls.length, {
        headers: { "content-type": "text/html" },
      });
    },
  };

  yield* sql`INSERT INTO crawl_budget.tulsa_day(day,mode) VALUES(${day}::date,'paired')`;
  yield* sql`INSERT INTO crawl_budget.native_host VALUES('chasencars','host:chasencarsauto.com',null)`;

  for (const url of new Set(TulsaControlUrls)) {
    yield* sql`INSERT INTO crawl_budget.native_route VALUES('chasencars','host:chasencarsauto.com','GET',${sha256(url)},${sha256("")},ARRAY['tulsa'])`;
  }

  for (const [ordinal, url] of TulsaControlUrls.entries()) {
    const demand = { day, ordinal, url };
    assert.equal((yield* tulsaDocument(demand, ordinary, archive, origin, clock)).status, 202);
    assert.equal(
      (yield* tulsaDocument(
        demand,
        { ...worker, runId: crypto.randomUUID() },
        archive,
        origin,
        clock,
      )).status,
      409,
    );
    assert.equal(calls.length, ordinal);
    const first = yield* tulsaDocument(demand, worker, archive, origin, clock);
    assert.equal(first.status, 200);
    const read = yield* tulsaDocument(demand, ordinary, archive, origin, clock);
    assert.equal(read.status, 200);
    assert.deepEqual(read.headers, first.headers);
    assert.equal(first.headers["x-tulsa-sha256"], sha256("owned response " + (ordinal + 1)));
    assert.equal(
      (yield* tulsaDocument(
        demand,
        { side: "vercel", runId: crypto.randomUUID() },
        archive,
        origin,
        clock,
      )).status,
      409,
    );
    assert.equal((yield* tulsaDocument(demand, worker, archive, origin, clock)).status, 200);
    assert.equal(calls.length, ordinal + 1);
    now += 1600;
  }

  assert.deepEqual(calls, [...TulsaControlUrls]);
  assert.equal(objects.size, 6);

  const bad = {
    ...archive,
    readIfSize: (_id: string, size: number) => Effect.succeed(new Uint8Array(size)),
  };

  assert.ok(
    yield* Effect.isFailure(
      tulsaDocument({ day, ordinal: 5, url: TulsaControlUrls[5] }, ordinary, bad, origin, clock),
    ),
  );
  assert.equal(calls.length, 6);
  const fallbackDay = "2026-11-19";
  now = Date.parse(fallbackDay + "T07:00:00Z");
  yield* sql`INSERT INTO crawl_budget.tulsa_day(day,mode) VALUES(${fallbackDay}::date,'vercel-only')`;

  const fallback = (ordinal: number) => ({
    id: crypto.randomUUID(),
    source: "chasencars",
    destination: {
      kind: "group" as const,
      method: "GET" as const,
      localYards: ["tulsa"],
      url: new URL(TulsaControlUrls[ordinal] ?? ""),
    },
    native: {
      runId,
      logicalKeySha256: tulsaLogicalKey(fallbackDay, ordinal),
      requestBodySha256: sha256(""),
    },
  });

  const reserve = (ordinal: number) =>
    admitTulsaFallback(fallback(ordinal), fallbackDay, runId, clock);

  for (const ordinal of TulsaControlUrls.keys()) {
    const attempt = fallback(ordinal);
    assert.equal((yield* admitTulsaFallback(attempt, fallbackDay, runId, clock)).decision, "send");
    yield* finish(
      "vercel",
      {
        id: attempt.id,
        outcome: { kind: "response", status: 200, challenge: false, retryAfter: null },
      },
      clock,
    );
    now += 1600;
    assert.equal((yield* reserve(ordinal)).decision, "defer");
  }

  yield* Effect.logInfo("Both Tulsa consumers read the six physical fixture responses", {
    physical: 6,
    liveDays: 0,
  });
});
