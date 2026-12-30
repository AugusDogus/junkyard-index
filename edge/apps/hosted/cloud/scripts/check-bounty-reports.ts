import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { userInfo } from "node:os";
import { reportProblem } from "../src/bounties/problems.ts";
import { createAuth } from "../src/migrations/auth.ts";
import { createBountyBoard } from "../src/migrations/bounty-board.ts";
import { createBountyProblems } from "../src/migrations/bounty-problem.ts";

// The tests' in-memory Postgres runs one query at a time, so only a real one can show that reports sent
// at the same moment count each other.
const BUYER = "bounty-report-buyer";
const BOUNTY = "11111111-1111-4111-8111-111111111111";

const report = (requestId: string) =>
  reportProblem(BUYER, {
    action: "report_problem",
    bountyId: BOUNTY,
    requestId,
    reason: "never_arrived",
  });

const check = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* createAuth;
  yield* createBountyBoard;
  yield* createBountyProblems;

  yield* sql`INSERT INTO auth."user" (id, name, email, email_verified, created_at, updated_at)
    VALUES (${BUYER}, 'Test Buyer', 'bounty-report@example.invalid', true, now(), now())`;

  yield* sql`INSERT INTO bounties.bounty
    (id, buyer_user_id, buyer_display_name, status, part_name, year_min, year_max, make, model,
     destination_zip, bounty_cents, platform_fee_cents, escrow_status)
    VALUES (${BOUNTY}::uuid, ${BUYER}, 'Test B.', 'shipped', 'Headlight', 2016, 2018, 'BMW', '330i',
      '78701', 20000, 3000, 'funded_held')`;

  const send = (ids: readonly string[]) =>
    Effect.forEach(ids, (id) => Effect.result(report(id)), { concurrency: "unbounded" }).pipe(
      Effect.map((results) => results.filter(({ _tag }) => _tag === "Success").length),
    );

  const stored = sql<{ count: number }>`SELECT count(*)::int AS count FROM bounties.problem`.pipe(
    Effect.map(([row]) => row?.count),
  );

  assert.equal(yield* send(Array.from({ length: 20 }, () => crypto.randomUUID())), 5);
  assert.equal(yield* stored, 5);

  yield* sql`DELETE FROM bounties.problem`;

  // One report whose answer was lost and that was sent again meanwhile: saved once, and never denied.
  const id = crypto.randomUUID();
  assert.equal(yield* send(Array.from({ length: 10 }, () => id)), 10);
  assert.equal(yield* stored, 1);
});

await Effect.runPromise(
  Effect.gen(function* () {
    const socket = yield* Config.String("TEST_PG_SOCKET");

    const url = Redacted.make(
      `postgresql://${userInfo().username}@localhost/postgres?host=${encodeURIComponent(socket)}`,
    );

    yield* check.pipe(Effect.provide(PgClient.layer({ url, maxConnections: 20 })));
  }),
);

console.log(
  "Verified that problem reports sent at once count each other and that a repeat is saved once.",
);
