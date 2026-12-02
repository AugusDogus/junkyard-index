import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { admit, finish } from "../src/crawl-budget/authority.ts";
import { Admission, type GroupAdmission, type Stack } from "../src/crawl-budget/protocol.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const hostA = "group-a.invalid";
const hostB = "group-b.invalid";

function group(
  host: string,
  localYards: string[],
  method: "GET" | "POST" = "POST",
): GroupAdmission {
  return {
    id: crypto.randomUUID(),
    source: "fixture",
    destination: {
      kind: "group",
      url: new URL("https://" + host + "/inventory?page=2"),
      localYards,
      method,
    },
    native: {
      runId: crypto.randomUUID(),
      logicalKeySha256: hash("rank-2"),
      requestBodySha256: hash(method === "GET" ? "" : "α/β"),
    },
  };
}

export const verifyGroupedBudget = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const clock = yield* TestClock.make();
  const time = clock.currentTimeMillis;

  const send = (stack: Stack, request: Admission) =>
    admit(stack, request, time).pipe(Effect.map((r) => r.decision));

  const close = (stack: Stack, id: string, status = 200, retryAfter: string | null = null) =>
    finish(
      stack,
      { id, outcome: { kind: "response", status, retryAfter, challenge: false } },
      time,
    );

  const next = () => group(hostA, ["alias", "a", "b"]);
  const bootstrap = () => group(hostB, [], "GET");

  yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms)
    VALUES ('host:group-a.invalid',100,1,10,250),('host:group-b.invalid',100,1,10,250),
      ('host:legacy.invalid',100,1,10,250),('yard:first',100,1,20,500),('yard:second',100,1,30,500)`;
  yield* sql`INSERT INTO crawl_budget.inventory_route VALUES
    ('fixture','a','host:group-a.invalid','yard:first'),('fixture','alias','host:group-a.invalid','yard:first'),
    ('fixture','b','host:group-a.invalid','yard:second'),('fixture','b','host:group-b.invalid','yard:second'),
    ('ordinary','other','host:legacy.invalid','yard:second')`;
  yield* sql`INSERT INTO crawl_budget.upstream(id,window_ms,max_requests,pacing_ms,block_ms)
    VALUES ('ario-fixture',3601000,48,2200,3600000)`;
  yield* sql`INSERT INTO crawl_budget.native_host VALUES
    ('fixture','host:group-a.invalid','ario-fixture'),('fixture','host:group-b.invalid',NULL)`;

  for (const request of [
    next(),
    group(hostB, ["b"]),
    bootstrap(),
    group(hostB, ["unknown"], "POST"),
  ]) {
    const { destination, native } = request;
    const sorted = [...destination.localYards].sort();
    // Distinct physical bodies are required for distinct yard memberships.
    const body = sorted.includes("unknown") ? hash("unmapped") : native.requestBodySha256;
    yield* sql`INSERT INTO crawl_budget.native_route VALUES
      ('fixture',${"host:" + destination.url.hostname},${destination.method},${hash(destination.url.href)},${body},
      ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(sorted)}::jsonb)))`;
  }

  const valid = next();
  const encoded = Schema.encodeSync(Admission)(valid);
  const schema = Schema.decodeUnknownOption(Admission, { onExcessProperty: "error" });
  assert.equal(schema({ ...encoded, extraScope: "yard:first" })._tag, "None");
  assert.equal(schema({ ...encoded, native: undefined })._tag, "None");
  assert.equal(
    schema({ ...encoded, destination: { ...encoded.destination, localYards: ["a", "a"] } })._tag,
    "None",
  );

  for (const bad of [
    group(hostA, ["a"]),
    group(hostA, []),
    group(hostA, ["b", "c"]),
    group(hostB, ["b"], "GET"),
    { ...valid, native: { ...valid.native, requestBodySha256: hash("changed") } },
    { ...bootstrap(), native: valid.native },
    {
      ...valid,
      destination: { ...valid.destination, url: new URL("https://" + hostA + "/inventory?page=3") },
    },
    {
      ...group(hostB, ["unknown"]),
      native: { ...valid.native, requestBodySha256: hash("unmapped") },
    },
    { ...valid, source: "other" },
  ])
    assert.equal(yield* send("cloudflare", bad), "defer");
  assert.equal(
    yield* send("vercel", {
      id: crypto.randomUUID(),
      source: "fixture",
      destination: {
        kind: "inventory",
        localYard: "b",
        url: valid.destination.url,
      },
    }),
    "defer",
  );

  const ordinary = (): Admission => ({
    id: crypto.randomUUID(),
    source: "ordinary",
    destination: {
      kind: "inventory",
      localYard: "other",
      url: new URL("https://legacy.invalid/catalog"),
    },
  });

  const prior = ordinary();
  assert.equal(yield* send("vercel", prior), "send");
  assert.equal(yield* send("cloudflare", next()), "defer");
  assert.equal(yield* close("vercel", prior.id), true);
  yield* clock.adjust(31);

  // These hosts initially have no shared rolling quota. Only their common physical yard can serialize them.
  const contenders = Array.from({ length: 32 }, (_, i) => ({
    stack: i % 2 ? ("vercel" as const) : ("cloudflare" as const),
    request: i % 2 ? next() : group(hostB, ["b"]),
  }));

  const results = yield* Effect.forEach(
    contenders,
    ({ stack, request }) =>
      send(stack, request).pipe(Effect.map((decision) => ({ stack, request, decision }))),
    { concurrency: 16 },
  );

  const winners = results.filter((r) => r.decision === "send");
  assert.equal(winners.length, 1);
  const [won] = winners;
  assert.ok(won);
  assert.equal(yield* send("vercel", ordinary()), "defer");
  assert.equal(yield* close(won.stack, won.request.id), true);
  yield* clock.adjust(3601001);

  yield* sql`UPDATE crawl_budget.native_host SET upstream='ario-fixture' WHERE host_scope='host:group-b.invalid'`;
  const midnight = Date.parse("2026-12-02T00:00:00Z");
  yield* clock.setTime(midnight - 40_000);
  const first = next();
  assert.equal(yield* send("vercel", first), "send");
  assert.equal(yield* send("vercel", first), "defer");
  assert.equal(yield* send("cloudflare", bootstrap()), "defer");
  assert.deepEqual(
    yield* sql`SELECT n.source,a.stack,n.method,n.target_sha256,n.local_yards,n.run_id::text,
    n.logical_key_sha256,n.request_body_sha256,(a.finished_at IS NULL) AS pending FROM crawl_budget.native_attempt n
    JOIN crawl_budget.attempt a ON a.id=n.attempt_id WHERE n.attempt_id=${first.id}`,
    [
      {
        source: "fixture",
        stack: "vercel",
        method: "POST",
        target_sha256: hash(first.destination.url.href),
        local_yards: ["a", "alias", "b"],
        run_id: first.native.runId,
        logical_key_sha256: first.native.logicalKeySha256,
        request_body_sha256: first.native.requestBodySha256,
        pending: true,
      },
    ],
  );
  assert.deepEqual(
    yield* sql`SELECT used FROM crawl_budget.scope WHERE id IN ('host:group-a.invalid','yard:first','yard:second') ORDER BY id`,
    [{ used: 1 }, { used: 1 }, { used: 1 }],
  );
  assert.equal(yield* close("cloudflare", first.id), false);
  assert.equal(yield* close("vercel", first.id), true);
  assert.equal(yield* close("vercel", first.id), true);
  yield* clock.adjust(2199);
  assert.equal(yield* send("cloudflare", bootstrap()), "defer");
  yield* clock.adjust(1);

  for (let i = 1; i < 48; i++) {
    const stack = i % 2 ? "cloudflare" : "vercel";
    const request = i % 2 ? bootstrap() : next();
    assert.equal(yield* send(stack, request), "send");
    assert.equal(yield* close(stack, request.id), true);
    yield* clock.adjust(2200);
  }

  yield* clock.setTime(midnight - 40_000 + 3600999);
  assert.equal(yield* send("vercel", bootstrap()), "defer");
  yield* clock.adjust(1);
  assert.equal(yield* send("vercel", first), "defer");
  const retry = next();
  assert.equal(yield* send("vercel", retry), "send");
  assert.equal(yield* close("vercel", retry.id, 429, "12"), true);
  yield* clock.adjust(11999);
  assert.equal(yield* send("cloudflare", bootstrap()), "defer");
  yield* clock.adjust(1);
  const blocked = bootstrap();
  assert.equal(yield* send("cloudflare", blocked), "send");
  assert.equal(yield* close("cloudflare", blocked.id, 429), true);
  yield* clock.adjust(3599999);
  assert.equal(yield* send("vercel", next()), "defer");
  yield* clock.adjust(1);
  yield* sql`UPDATE crawl_budget.scope SET daily_limit=used,vercel_reserve=0 WHERE id='yard:second'`;
  assert.equal(yield* send("vercel", next()), "defer");
  assert.equal(yield* send("vercel", bootstrap()), "send");
  yield* Effect.logInfo(
    "Grouped authority verified 32 overlapping contenders, one physical debit per scope, immutable bindings and the shared 48/3601s rolling cap.",
  );
});
