import { PgliteClient } from "@effect/sql-pglite";
import {
  deliveryMethodFor,
  type BountyStatus,
  type DeliveryPreference,
  type EscrowStatus,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { expect, test } from "bun:test";
import { Effect, Redacted, Result } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "../migrations/bounty-problem.ts";
import { createVisibility } from "../search-visibility-fixtures.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import { prepareEscrowCheckout, reopenReturnedRefund } from "./escrow-store.ts";
import { readBountyHandoff, readHandoff } from "./handoff.ts";
import { listBountyBoard, mutateBounty, type DealCommand } from "./store.ts";
import { readCheckoutContact, type BountyStripeConnect } from "./stripe-connect.ts";

const BUYER = "buyer-1";
const PULLER = "puller-1";
const PAYMENT = "pi_handoff_1";

const ADDRESS = {
  line1: "100 Test Street",
  line2: "Unit 4",
  city: "Austin",
  state: "TX",
  postal_code: "78701",
};

const session = (shipping: boolean, phone: string | null) => ({
  id: "cs_test_handoff",
  customer_details: { phone },
  collected_information: {
    shipping_details: shipping ? { name: "Rob Buyer", address: ADDRESS } : null,
  },
});

/** A Stripe that answers with one body and counts how often it is asked. */
function stripeWith(body: string, status = 200) {
  const asked: string[] = [];

  const connect: BountyStripeConnect = {
    token: Redacted.make("sk_test_handoff"),
    webhookSecret: Redacted.make("whsec_handoff"),
    live: false,
    enabled: true,
    transport: (url) => {
      asked.push(url.pathname + url.search);

      return Promise.resolve(new Response(body, { status }));
    },
  };

  return { asked, connect };
}

const paidStripe = () => stripeWith(JSON.stringify({ data: [session(true, "+15125550134")] }));

const noZip = () => Effect.succeed(null);

const act = (userId: string, command: DealCommand) => mutateBounty(userId, "Test", command, noZip);

/** Posts a bounty and gets one offer accepted. Returns its id. */
const acceptedBounty = Effect.fnUntraced(function* (
  deliveryPreference: DeliveryPreference,
  deliveryMethod?: "ship" | "pickup",
) {
  const sql = yield* SqlClient.SqlClient;

  const { id: bountyId } = yield* act(BUYER, {
    action: "create_bounty",
    partName: "Headlight",
    yearMin: 2016,
    yearMax: 2018,
    make: "BMW",
    model: "330i",
    destinationZip: "78701",
    deliveryPreference,
    bountyCents: 20_000,
    shippingCents: 0,
  });

  yield* act(PULLER, {
    action: "submit_offer",
    bountyId,
    offerCents: 19_000,
    shippingCents: 0,
    yardName: "Wrench-A-Part Austin",
    etaDays: 2,
    deliveryMethod,
  });

  const [offer] = yield* sql<{ id: string }>`SELECT id::text AS id FROM bounties.offer
    WHERE bounty_id = ${bountyId}::uuid`;

  yield* act(BUYER, {
    action: "accept_offer",
    bountyId,
    offerId: offer?.id ?? "",
    seenOffer: {
      offerCents: 19_000,
      shippingCents: 0,
      deliveryMethod: deliveryMethodFor(deliveryPreference, deliveryMethod),
      etaDays: 2,
    },
  });

  return bountyId;
});

const setState = Effect.fnUntraced(function* (
  bountyId: string,
  status: BountyStatus,
  escrow: EscrowStatus,
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE bounties.bounty
    SET status = ${status}, escrow_status = ${escrow}, stripe_payment_intent_id = ${PAYMENT}
    WHERE id = ${bountyId}::uuid`;
});

const run = <E>(scenario: Effect.Effect<void, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* createInventory;
      yield* createVisibility;
      yield* createSearch;
      yield* createYardPoints;
      yield* createAuth;
      yield* createBountyBoard;
      yield* addOfferDeliveryMethod;
      yield* createBountyProblems;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`INSERT INTO auth."user" (id, name, email, email_verified, created_at, updated_at)
        VALUES (${BUYER}, 'Rob Buyer', 'buyer@example.invalid', true, now(), now()),
          (${PULLER}, 'Sam Puller', 'puller@example.invalid', true, now(), now()),
          ('puller-2', 'Alex Other', 'other@example.invalid', true, now(), now())`;
      yield* scenario;
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );

test("the buyer and the accepted puller see the same address, and nobody else learns the bounty exists", () =>
  run(
    Effect.gen(function* () {
      const bountyId = yield* acceptedBounty("ship_to_me");
      yield* setState(bountyId, "claimed", "funded_held");

      const { asked, connect } = paidStripe();
      const puller = yield* readHandoff(connect, PULLER, bountyId);

      expect(puller).toEqual({
        ok: true,
        handoff: {
          kind: "ship",
          shipTo: {
            name: "Rob Buyer",
            line1: "100 Test Street",
            line2: "Unit 4",
            city: "Austin",
            state: "TX",
            postalCode: "78701",
          },
          contact: { by: "phone", phone: "+15125550134" },
          puller: { name: "Sam P.", email: "puller@example.invalid" },
        },
      });
      expect(yield* readHandoff(connect, BUYER, bountyId)).toEqual(puller);
      expect(asked).toHaveLength(2);
      expect(asked[0]).toContain(`payment_intent=${PAYMENT}`);

      expect(yield* readHandoff(connect, "puller-2", bountyId)).toMatchObject({ status: 404 });
      expect(
        yield* readHandoff(connect, PULLER, "99999999-9999-4999-8999-999999999999"),
      ).toMatchObject({ status: 404 });
      expect(asked).toHaveLength(2);
    }),
  ));

test("the address is open only while the payment is held, and Stripe is not asked otherwise", () =>
  run(
    Effect.gen(function* () {
      const bountyId = yield* acceptedBounty("ship_to_me");
      const { asked, connect } = paidStripe();

      const closed: readonly (readonly [BountyStatus, EscrowStatus])[] = [
        ["claimed", "unfunded"],
        ["claimed", "checkout_pending"],
        ["claimed", "refunded"],
        ["pulled", "refunded"],
        ["shipped", "refunded"],
        // A refund that is still owed: the deal is over either way.
        ["cancelled", "funded_held"],
        ["cancelled", "refunded"],
        ["completed", "ready_for_payout"],
        ["completed", "payout_released"],
      ];

      for (const [status, escrow] of closed) {
        yield* setState(bountyId, status, escrow);
        expect(yield* readHandoff(connect, PULLER, bountyId)).toMatchObject({ status: 409 });
        expect(yield* readHandoff(connect, BUYER, bountyId)).toMatchObject({ status: 409 });
      }

      expect(asked).toEqual([]);

      for (const status of ["claimed", "pulled", "shipped"] as const) {
        yield* setState(bountyId, status, "funded_held");
        expect(yield* readHandoff(connect, PULLER, bountyId)).toMatchObject({ ok: true });
      }
    }),
  ));

test("the details close 30 days after the part is shipped, or pulled for a pickup", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { asked, connect } = paidStripe();

      for (const [preference, status, column] of [
        ["ship_to_me", "shipped", "shipped_at"],
        ["local_pickup", "pulled", "pulled_at"],
      ] as const) {
        const bountyId = yield* acceptedBounty(preference);
        yield* setState(bountyId, status, "funded_held");

        yield* sql`UPDATE bounties.bounty SET ${sql(column)} = now() - interval '29 days'
          WHERE id = ${bountyId}::uuid`;
        expect(yield* readHandoff(connect, PULLER, bountyId)).toMatchObject({ ok: true });

        const before = asked.length;

        yield* sql`UPDATE bounties.bounty SET ${sql(column)} = now() - interval '31 days'
          WHERE id = ${bountyId}::uuid`;

        for (const person of [PULLER, BUYER])
          expect(yield* readHandoff(connect, person, bountyId)).toMatchObject({ status: 409 });

        expect(asked).toHaveLength(before);
      }

      // Pulled and never shipped closes too. Shipped in time, it stays open for its own 30 days.
      const bountyId = yield* acceptedBounty("ship_to_me");
      yield* sql`UPDATE bounties.bounty SET pulled_at = now() - interval '31 days'
        WHERE id = ${bountyId}::uuid`;
      yield* setState(bountyId, "pulled", "funded_held");

      for (const person of [PULLER, BUYER])
        expect(yield* readHandoff(connect, person, bountyId)).toMatchObject({
          status: 409,
          message: expect.stringContaining("30 days after the part is pulled"),
        });

      yield* sql`UPDATE bounties.bounty SET status = 'shipped', shipped_at = now() - interval '5 days'
        WHERE id = ${bountyId}::uuid`;
      expect(yield* readHandoff(connect, PULLER, bountyId)).toMatchObject({ ok: true });
    }),
  ));

test("a request without a valid session is told to sign in, before anything is looked up", () =>
  run(
    Effect.gen(function* () {
      const bountyId = yield* acceptedBounty("ship_to_me");
      yield* setState(bountyId, "claimed", "funded_held");

      for (const cookie of ["", "better-auth.session_token=forged.signature"])
        expect(
          yield* readBountyHandoff(
            cookie,
            bountyId,
            Redacted.make("a-test-secret-of-32-characters-xx"),
          ),
        ).toEqual({ ok: false, status: 401, message: "Sign in to see these details." });
    }),
  ));

test("a puller who was replaced loses the details to the new one", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const bountyId = yield* acceptedBounty("ship_to_me");
      yield* setState(bountyId, "claimed", "funded_held");
      yield* sql`UPDATE bounties.bounty SET claimed_by_user_id = 'puller-2'
        WHERE id = ${bountyId}::uuid`;

      const { connect } = paidStripe();
      expect(yield* readHandoff(connect, PULLER, bountyId)).toMatchObject({ status: 404 });
      expect(yield* readHandoff(connect, "puller-2", bountyId)).toMatchObject({
        handoff: { puller: { name: "Alex O.", email: "other@example.invalid" } },
      });
    }),
  ));

test("a refund that comes back opens a deal in progress again, and never a cancelled one", () =>
  run(
    Effect.gen(function* () {
      const { connect } = paidStripe();

      for (const [status, after] of [
        ["claimed", { ok: true }],
        ["cancelled", { status: 409 }],
      ] as const) {
        const bountyId = yield* acceptedBounty("ship_to_me");
        yield* setState(bountyId, status, "refunded");
        expect(yield* readHandoff(connect, PULLER, bountyId)).toMatchObject({ status: 409 });
        yield* reopenReturnedRefund(bountyId);
        expect(yield* readHandoff(connect, PULLER, bountyId)).toMatchObject(after);
      }
    }),
  ));

test("a pickup shows how to reach each other and where the part is, never an address", () =>
  run(
    Effect.gen(function* () {
      const bountyId = yield* acceptedBounty("local_pickup");
      yield* setState(bountyId, "claimed", "funded_held");

      expect(yield* readHandoff(paidStripe().connect, PULLER, bountyId)).toEqual({
        ok: true,
        handoff: {
          kind: "pickup",
          buyerName: "Rob B.",
          contact: { by: "phone", phone: "+15125550134" },
          puller: { name: "Sam P.", email: "puller@example.invalid" },
          yardName: "Wrench-A-Part Austin",
        },
      });
    }),
  ));

test("a payment without an address or phone falls back to email, so nobody is stuck", () =>
  run(
    Effect.gen(function* () {
      const bountyId = yield* acceptedBounty("ship_to_me");
      yield* setState(bountyId, "claimed", "funded_held");

      const missing = {
        ok: true,
        handoff: {
          kind: "address_missing",
          buyerName: "Rob B.",
          contact: { by: "email", email: "buyer@example.invalid" },
          puller: { name: "Sam P.", email: "puller@example.invalid" },
        },
      } as const;

      for (const data of [[], [{ id: "cs_test_old" }], [session(false, null)]])
        expect(
          yield* readHandoff(stripeWith(JSON.stringify({ data })).connect, PULLER, bountyId),
        ).toEqual(missing);
    }),
  ));

test("the accepted offer settles shipping or pickup when the buyer takes either", () =>
  run(
    Effect.gen(function* () {
      const cases = [
        ["either", "pickup", "pickup"],
        ["either", "ship", "ship"],
        // An offer sent from a page loaded before offers could say.
        ["either", undefined, "ship"],
        // The buyer already decided, so an offer cannot change it.
        ["ship_to_me", "pickup", "ship"],
        ["local_pickup", "ship", "pickup"],
      ] as const;

      for (const [preference, offered, settled] of cases) {
        const bountyId = yield* acceptedBounty(preference, offered);

        expect((yield* prepareEscrowCheckout(BUYER, bountyId)).deliveryMethod).toBe(settled);

        const { bounties } = yield* listBountyBoard(
          { status: "all", bounty: bountyId },
          { id: BUYER, displayName: "Rob B." },
        );

        expect(bounties.find(({ id }) => id === bountyId)?.offers[0]?.deliveryMethod).toBe(settled);
      }
    }),
  ));

test("an offer accepted before the column was filled is shipped, not stuck", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const bountyId = yield* acceptedBounty("either", "pickup");
      yield* sql`UPDATE bounties.offer SET delivery_method = NULL`;

      expect((yield* prepareEscrowCheckout(BUYER, bountyId)).deliveryMethod).toBe("ship");
    }),
  ));

test("the board, payment and details still work before the migration has run", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const bountyId = yield* acceptedBounty("either");
      yield* sql`ALTER TABLE bounties.offer DROP COLUMN delivery_method`;

      const { bounties } = yield* listBountyBoard(
        { status: "all" },
        { id: BUYER, displayName: "Rob B." },
      );

      expect(bounties[0]?.offers[0]?.deliveryMethod).toBe("ship");
      expect((yield* prepareEscrowCheckout(BUYER, bountyId)).deliveryMethod).toBe("ship");
      yield* setState(bountyId, "claimed", "funded_held");
      expect(yield* readHandoff(paidStripe().connect, PULLER, bountyId)).toMatchObject({
        handoff: { kind: "ship" },
      });
    }),
  ));

test("a pickup offer cannot charge for shipping", () =>
  run(
    Effect.gen(function* () {
      const bountyId = yield* act(BUYER, {
        action: "create_bounty",
        partName: "Headlight",
        yearMin: 2016,
        yearMax: 2018,
        make: "BMW",
        model: "330i",
        destinationZip: "78701",
        deliveryPreference: "either",
        bountyCents: 20_000,
        shippingCents: 3500,
      }).pipe(Effect.map(({ id }) => id));

      const refused = yield* act(PULLER, {
        action: "submit_offer",
        bountyId,
        offerCents: 19_000,
        shippingCents: 3500,
        yardName: "Wrench-A-Part Austin",
        etaDays: 2,
        deliveryMethod: "pickup",
      }).pipe(Effect.result);

      expect(Result.isFailure(refused) && refused.failure).toMatchObject({ status: 400 });
    }),
  ));

test("an old pickup offer that asks for shipping is listed and accepted without it", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      for (const [preference, method, shipping] of [
        ["local_pickup", null, 0],
        ["either", "pickup", 0],
        ["either", null, 3500],
      ] as const) {
        const { id: bountyId } = yield* act(BUYER, {
          action: "create_bounty",
          partName: "Headlight",
          yearMin: 2016,
          yearMax: 2018,
          make: "BMW",
          model: "330i",
          destinationZip: "78701",
          deliveryPreference: preference,
          bountyCents: 20_000,
          shippingCents: 0,
        });

        const [offer] = yield* sql<{ id: string }>`INSERT INTO bounties.offer
          (bounty_id, puller_user_id, puller_display_name, offer_cents, shipping_cents, yard_name,
           eta_days, delivery_method, status)
          VALUES (${bountyId}::uuid, ${PULLER}, 'Sam P.', 19000, 3500, 'Wrench-A-Part Austin', 2,
            ${method}, 'pending')
          RETURNING id::text AS id`;

        const listed = yield* listBountyBoard(
          { status: "all" },
          { id: BUYER, displayName: "Rob B." },
        );

        expect(listed.bounties.find(({ id }) => id === bountyId)?.offers[0]?.shippingCents).toBe(
          shipping,
        );

        yield* act(BUYER, {
          action: "accept_offer",
          bountyId,
          offerId: offer?.id ?? "",
          seenOffer: {
            offerCents: 19_000,
            shippingCents: shipping,
            deliveryMethod: deliveryMethodFor(preference, method),
            etaDays: 2,
          },
        });

        expect(
          yield* sql`SELECT bounty_cents, shipping_cents FROM bounties.bounty
            WHERE id = ${bountyId}::uuid`,
        ).toEqual([{ bounty_cents: 19_000, shipping_cents: shipping }]);
      }
    }),
  ));

test("an error from Stripe or an unreadable answer never carries what the buyer typed", async () => {
  const answers = [
    stripeWith('{"data":[{"customer_details":{"phone":5125550134}}]}'),
    stripeWith('{"data":[{"line1":"100 Test Street'),
    stripeWith('{"error":{"message":"Bad address 100 Test Street","type":"api_error"}}', 400),
  ];

  for (const { connect } of answers) {
    const read = await Effect.runPromise(readCheckoutContact(connect, PAYMENT).pipe(Effect.result));

    if (Result.isSuccess(read)) throw new Error("Expected the read to fail");
    expect(JSON.stringify(read.failure) + String(read.failure)).not.toMatch(/Test Street|5550134/u);
  }
});
