import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Redacted, Result } from "effect";
import { SqlClient } from "effect/sql";
import { userInfo } from "node:os";
import { reportProblem } from "../src/bounties/problems.ts";
import { mutateBounty } from "../src/bounties/store.ts";
import { changeTerms } from "../src/bounties/terms.ts";
import { createAuth } from "../src/migrations/auth.ts";
import { createBountyBoard } from "../src/migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../src/migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "../src/migrations/bounty-problem.ts";

// The tests' in-memory Postgres runs one query at a time, so only a real one can show what happens to
// requests that arrive at the same moment.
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
  yield* addOfferDeliveryMethod;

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

  // An offer and a change of the terms it was written on: exactly one of them is saved, whichever is first.
  const old = { deliveryPreference: "ship_to_me", bountyCents: 20_000, shippingCents: 0 } as const;
  const won = { offer: 0, change: 0 };

  yield* sql`INSERT INTO auth."user" (id, name, email, email_verified, created_at, updated_at)
    VALUES ('bounty-puller', 'Test Puller', 'bounty-puller@example.invalid', true, now(), now())`;

  for (let round = 0; round < 40; round += 1) {
    yield* sql`DELETE FROM bounties.offer`;
    yield* sql`UPDATE bounties.bounty SET status = 'open', escrow_status = 'unfunded',
      bounty_cents = 20000, shipping_cents = 0, delivery_preference = 'ship_to_me'`;

    const offer = mutateBounty("bounty-puller", "Test P.", {
      action: "submit_offer",
      bountyId: BOUNTY,
      offerCents: 20_000,
      shippingCents: 0,
      yardName: "Test Yard",
      etaDays: 2,
      seenTerms: old,
    });

    const change = changeTerms(BUYER, {
      action: "change_terms",
      bountyId: BOUNTY,
      ...old,
      bountyCents: 25_000,
      seenTerms: old,
    });

    const [offered, changed] = yield* Effect.all([Effect.result(offer), Effect.result(change)], {
      concurrency: "unbounded",
    });

    const offerSaved = Result.isSuccess(offered);

    assert.notEqual(offerSaved, Result.isSuccess(changed));
    won[offerSaved ? "offer" : "change"] += 1;
  }

  console.log("An offer and a change at once: first was", won);

  // Twenty different requests from one account at once: the limit holds.
  const posts = yield* Effect.forEach(
    Array.from({ length: 20 }, () => crypto.randomUUID()),
    (requestId) =>
      Effect.result(
        mutateBounty(
          "bounty-puller",
          "Test P.",
          {
            action: "create_bounty",
            requestId,
            partName: "Headlight",
            yearMin: 2016,
            yearMax: 2018,
            make: "BMW",
            model: "330i",
            destinationZip: "78701",
            ...old,
          },
          () => Effect.succeed(null),
        ),
      ),
    { concurrency: "unbounded" },
  );

  assert.equal(posts.filter(Result.isSuccess).length, 5);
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
  "Verified that problem reports sent at once count each other, that a repeat is saved once, that an offer and a change of terms never both go through, and that the posting limit holds.",
);
