import { strict as assert } from "node:assert";
import { ALSHNED_CONTACT } from "@junkyard-index/crawlers/alshned";
import { ReceiptUnavailable } from "@junkyard-index/crawlers/bristol-census";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { liveDocument } from "../src/bristol/live-document.ts";
import type { Received } from "../src/bristol/transport.ts";
import { admit, finish } from "../src/crawl-budget/authority.ts";

export const verifyBristolCooldown = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const clock = yield* TestClock.make();
  const time = clock.currentTimeMillis;
  const url = ALSHNED_CONTACT;
  const id = crypto.randomUUID();
  const failure = (message: string) => new ReceiptUnavailable({ ordinal: 0, url, message });
  let prior: Received | null = null;
  let sends = 0;

  const read = liveDocument(
    0,
    url,
    {
      intent: Effect.succeed(id),
      prior: () => Effect.sync(() => prior),
      save: (_, observed) =>
        Effect.sync(() => {
          prior = observed;
        }),
    },
    {
      now: () => clock.currentTimeMillisUnsafe(),
      admit: (attempt) =>
        admit("cloudflare", attempt, time).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError(() => failure("admission failed")),
        ),
      finish: (receipt) =>
        finish("cloudflare", receipt, time).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError(() => failure("completion failed")),
        ),
      send: async () => {
        sends++;

        return new Response("slow down", { status: 429, headers: { "Retry-After": "120" } });
      },
    },
  );

  assert.match((yield* Effect.flip(read)).message, /deferred/);
  assert.equal(sends, 0);

  yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms)
    VALUES ('host:alshnedauto.com',2,1,2500,5000),('yard:bristol',2,1,2500,5000)`;
  yield* sql`INSERT INTO crawl_budget.inventory_route VALUES ('alshned','bristol','host:alshnedauto.com','yard:bristol')`;
  assert.match((yield* Effect.flip(read)).message, /ended with status/);
  assert.match((yield* Effect.flip(read)).message, /ended with status/);
  assert.equal(sends, 1);
  const destination = { kind: "inventory" as const, localYard: "bristol", url: new URL(url) };
  const oldAttempt = { id: crypto.randomUUID(), source: "alshned", destination };
  yield* clock.adjust(119999);
  assert.equal((yield* admit("vercel", oldAttempt, time)).decision, "defer");
  yield* clock.adjust(1);
  assert.equal((yield* admit("vercel", oldAttempt, time)).decision, "send");
  assert.equal(
    yield* finish("vercel", { id: oldAttempt.id, outcome: { kind: "unanswered" } }, time),
    true,
  );

  const observed = yield* sql`SELECT count(*)::int AS charges FROM crawl_budget.attempt
    WHERE id=${id} AND finished_at IS NOT NULL AND outcome->>'status'='429' AND outcome->>'retryAfter'='120'`;

  assert.deepEqual(observed[0], { charges: 1 });
});
