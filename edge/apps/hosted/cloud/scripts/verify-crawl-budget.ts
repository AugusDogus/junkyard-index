import { verifyArmyAcquisition } from "./verify-army-acquisition.ts";
import { verifyUrgiisClose } from "./verify-urgiis-close.ts";
import { verifyUrgiisOrdinary } from "./verify-urgiis-ordinary.ts";
import { verifyNativeArchive } from "./verify-native-archive.ts";
import { verifyGroupedBudget } from "./verify-grouped-budget.ts";
import { verifyBristolPairing, verifyBristolFallback } from "./verify-bristol-pairing.ts";
import { verifyBristolCooldown } from "./verify-bristol-cooldown.ts";
import { strict as assert } from "node:assert";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { admit, finish } from "../src/crawl-budget/authority.ts";
import type { Admission, Completion } from "../src/crawl-budget/protocol.ts";
import { createBristolPairing } from "../src/migrations/bristol-pairing.ts";
import { createGroupedCrawlBudget } from "../src/migrations/grouped-crawl-budget.ts";
import { createCrawlBudget } from "../src/migrations/crawl-budget.ts";

const inventory = (source = "a", hostname = "one.invalid", localYard = "001"): Admission => ({
  id: crypto.randomUUID(),
  source,
  destination: { kind: "inventory", localYard, url: new URL(`https://${hostname}/inventory`) },
});

const discovery = (path: string): Admission => ({
  id: crypto.randomUUID(),
  source: "a",
  destination: { kind: "discovery", method: "GET", url: new URL(`https://one.invalid/${path}`) },
});

const response = (
  id: string,
  status: number,
  retryAfter: string | null = null,
  challenge = false,
): Completion => ({ id, outcome: { kind: "response", status, retryAfter, challenge } });

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* createCrawlBudget;
  yield* createGroupedCrawlBudget;
  yield* createBristolPairing;
  yield* sql`INSERT INTO crawl_budget.scope(id, daily_limit, vercel_reserve, pacing_ms, block_ms)
    VALUES ('host:one.invalid',4,1,100,5000), ('host:two.invalid',4,1,100,5000),
      ('yard:physical',3,1,200,6000), ('yard:other',3,1,200,6000)`;
  yield* sql`INSERT INTO crawl_budget.inventory_route VALUES
    ('a','001','host:one.invalid','yard:physical'), ('b','east','host:two.invalid','yard:physical'),
    ('a','002','host:one.invalid','yard:other')`;
  yield* sql`INSERT INTO crawl_budget.discovery_route VALUES ('a','https://one.invalid/locations','host:one.invalid')`;

  const clock = yield* TestClock.make();
  const time = clock.currentTimeMillis;
  const midnight = Date.parse("2026-12-01T00:00:00Z");
  yield* clock.setTime(midnight - 250);

  const candidates = Array.from({ length: 32 }, (_, index) => ({
    stack: index % 2 === 0 ? ("vercel" as const) : ("cloudflare" as const),
    request: index % 2 === 0 ? inventory() : inventory("b", "two.invalid", "east"),
  }));

  const winners = yield* Effect.forEach(
    candidates,
    ({ stack, request }) =>
      admit(stack, request, time).pipe(Effect.map((decision) => ({ stack, request, decision }))),
    { concurrency: 16 },
  );

  const grants = winners.filter(({ decision }) => decision.decision === "send");
  assert.equal(grants.length, 1);
  const [winner] = grants;
  assert.ok(winner);
  assert.deepEqual(winner.decision, { decision: "send", validForMs: 250 });
  assert.equal((yield* admit(winner.stack, winner.request, time)).decision, "defer");

  yield* clock.adjust(300);
  // Even an expired/lost grant holds both scopes until the attempt is reconciled.
  assert.equal((yield* admit("vercel", inventory(), time)).decision, "defer");
  const block = response(winner.request.id, 429, "10");
  assert.equal(
    yield* finish(winner.stack === "vercel" ? "cloudflare" : "vercel", block, time),
    false,
  );
  assert.equal(yield* finish(winner.stack, block, time), true);
  assert.equal(yield* finish(winner.stack, block, time), true);
  assert.equal(yield* finish(winner.stack, response(winner.request.id, 200), time), false);
  yield* clock.adjust(9999);
  assert.equal(
    (yield* admit("cloudflare", inventory("b", "two.invalid", "east"), time)).decision,
    "defer",
  );
  yield* clock.adjust(1);

  assert.equal((yield* admit("cloudflare", discovery("inventory"), time)).decision, "defer");
  assert.equal(
    (yield* admit("cloudflare", discovery("locations?yard=001"), time)).decision,
    "defer",
  );
  assert.equal((yield* admit("vercel", inventory("a", "two.invalid"), time)).decision, "defer");
  assert.equal(
    (yield* admit("vercel", inventory("a", "one.invalid", "unknown"), time)).decision,
    "defer",
  );
  assert.equal((yield* admit(winner.stack, winner.request, time)).decision, "defer");

  const first = inventory();
  assert.equal((yield* admit("cloudflare", first, time)).decision, "send");
  assert.equal(
    (yield* admit("vercel", inventory("a", "one.invalid", "002"), time)).decision,
    "defer",
  );
  assert.equal(
    yield* finish("cloudflare", { id: first.id, outcome: { kind: "unanswered" } }, time),
    true,
  );
  yield* clock.adjust(199);
  assert.equal(
    (yield* admit("vercel", inventory("b", "two.invalid", "east"), time)).decision,
    "defer",
  );
  yield* clock.adjust(1);
  const second = inventory("b", "two.invalid", "east");
  assert.equal((yield* admit("cloudflare", second, time)).decision, "send");
  assert.equal(yield* finish("cloudflare", response(second.id, 403), time), true);
  yield* clock.adjust(5999);
  assert.equal((yield* admit("vercel", inventory(), time)).decision, "defer");
  yield* clock.adjust(1);
  assert.equal((yield* admit("cloudflare", inventory(), time)).decision, "defer");
  const third = inventory();
  assert.equal((yield* admit("vercel", third, time)).decision, "send");
  const resume = new Date(midnight + 60_000).toUTCString();
  assert.equal(yield* finish("vercel", response(third.id, 200, resume, true), time), true);
  yield* clock.setTime(midnight + 59_999);
  assert.equal((yield* admit("vercel", discovery("locations"), time)).decision, "defer");
  yield* clock.adjust(1);
  assert.equal((yield* admit("vercel", inventory(), time)).decision, "defer");
  const discover = discovery("locations");
  assert.equal((yield* admit("cloudflare", discover, time)).decision, "send");
  assert.equal(yield* finish("cloudflare", response(discover.id, 200), time), true);
  yield* clock.adjust(100);
  const final = inventory("a", "one.invalid", "002");
  assert.equal((yield* admit("vercel", final, time)).decision, "send");
  assert.equal(yield* finish("vercel", response(final.id, 200), time), true);
  yield* clock.adjust(500);
  assert.equal((yield* admit("vercel", discovery("locations"), time)).decision, "defer");

  const counts =
    yield* sql`SELECT used, candidate_used FROM crawl_budget.scope WHERE id='yard:physical'`;

  assert.deepEqual(counts, [{ used: 3, candidate_used: 2 }]);

  const tomorrow = midnight + 86_400_000;
  yield* clock.setTime(tomorrow + 86_400_000 - 250);
  const beforeMidnight = inventory();
  assert.equal((yield* admit("vercel", beforeMidnight, time)).decision, "send");
  assert.equal(yield* finish("vercel", response(beforeMidnight.id, 429, "8"), time), true);
  yield* clock.adjust(7999);
  assert.equal(
    (yield* admit("cloudflare", inventory("b", "two.invalid", "east"), time)).decision,
    "defer",
  );
  yield* clock.adjust(1);
  const afterMidnight = inventory();
  assert.equal((yield* admit("vercel", afterMidnight, time)).decision, "send");
  assert.equal(yield* finish("vercel", response(afterMidnight.id, 403, "invalid"), time), true);
  yield* clock.adjust(86_400_000);
  assert.equal((yield* admit("vercel", inventory(), time)).decision, "defer");
  // Also exercise Postgres wall time through the same entry points as the Worker.
  yield* sql`INSERT INTO crawl_budget.scope(id, daily_limit, vercel_reserve, pacing_ms, block_ms)
    VALUES ('host:clock.invalid', 1, 0, 1, 5000)`;
  yield* sql`INSERT INTO crawl_budget.discovery_route VALUES ('a','https://clock.invalid/locations','host:clock.invalid')`;

  const live: Admission = {
    id: crypto.randomUUID(),
    source: "a",
    destination: {
      kind: "discovery",
      method: "GET",
      url: new URL("https://clock.invalid/locations"),
    },
  };

  assert.equal((yield* admit("vercel", live)).decision, "send");
  assert.equal(yield* finish("vercel", response(live.id, 200)), true);
  yield* Effect.logInfo(
    "32 concurrent admissions across two stacks and hosts, one shared yard grant. Pacing, daily limits, reserved capacity and cooldown checks passed.",
  );
  yield* verifyBristolCooldown;
  yield* verifyBristolPairing;
  yield* verifyBristolFallback;
  yield* verifyGroupedBudget;
  yield* verifyNativeArchive;
  yield* verifyUrgiisOrdinary;
  yield* verifyUrgiisClose;
  yield* verifyArmyAcquisition;
});

await Effect.runPromise(
  Effect.gen(function* () {
    const socket = yield* Config.String("TEST_PG_SOCKET").pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/)),
        ),
      ),
    );

    yield* verify.pipe(
      Effect.provide(
        PgClient.layer({
          path: `${socket}/.s.PGSQL.5432`,
          database: "postgres",
          maxConnections: 16,
          prepare: false,
        }),
      ),
      Effect.scoped,
    );
  }),
);
