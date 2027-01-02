import { PgliteClient } from "@effect/sql-pglite";
import type { BountyTerms, DeliveryPreference } from "@junkyard-index/hosted-cloud-web/bounties";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { expect, test } from "bun:test";
import { ConfigProvider, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "../migrations/bounty-problem.ts";
import { createPullerAlerts } from "../migrations/bounty-puller-alert.ts";
import { createVisibility } from "../search-visibility-fixtures.ts";
import { createInventory } from "../migrations/inventory.ts";
import { addPullerEmailAlerts } from "../migrations/puller-email-alerts.ts";
import { createSearch } from "../migrations/search.ts";
import {
  notifyMatchingPullersForNewBounty,
  notifyPullersOfChange,
  type PullerEmailSender,
} from "./puller-alerts.ts";
import { executeBountyCommand } from "./service.ts";
import { listBountyBoard } from "./store.ts";

const BUYER = { id: "buyer-1", email: "buyer@example.invalid" };
const PULLER = { id: "ships", email: "ships@example.invalid" };
const BOUNTY = "11111111-1111-4111-8111-111111111111";

const POSTED: BountyTerms = {
  deliveryPreference: "ship_to_me",
  bountyCents: 12_000,
  shippingCents: 3500,
};

const EITHER: BountyTerms = {
  deliveryPreference: "either",
  bountyCents: 20_000,
  shippingCents: 5000,
};

const run = <E>(scenario: Effect.Effect<void, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* createInventory;
      yield* createVisibility;
      yield* createSearch;
      yield* createYardPoints;
      yield* createAuth;
      yield* createBountyBoard;
      yield* addPullerEmailAlerts;
      yield* addOfferDeliveryMethod;
      yield* createBountyProblems;
      yield* createPullerAlerts;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`INSERT INTO auth."user" (id, name, email, email_verified, created_at, updated_at)
        SELECT id, id, id || '@example.invalid', true, now(), now()
        FROM unnest(ARRAY['buyer-1', 'ships', 'meets', 'meets-too', 'far']) AS id`;

      yield* sql`INSERT INTO bounties.puller_profile
        (user_id, display_name, home_zip, metro_area, state_abbr, lat, lng, frequent_yards, can_ship)
        VALUES ('ships', 'Ships', '78701', 'Austin', 'TX', 30.27, -97.74, 'Any yard', true),
          ('meets', 'Meets', '78701', 'Austin', 'TX', 30.28, -97.73, 'Any yard', false),
          ('far', 'Far', '07059', 'Warren', 'NJ', 40.63, -74.5, 'Any yard', false)`;

      yield* sql`INSERT INTO bounties.bounty
        (id, buyer_user_id, buyer_display_name, part_name, year_min, year_max, make, model,
         destination_zip, destination_city, destination_state, destination_lat, destination_lng,
         delivery_preference, bounty_cents, shipping_cents, platform_fee_cents)
        VALUES (${BOUNTY}::uuid, ${BUYER.id}, 'Rob B.', 'Hood', 2016, 2018, 'BMW', '330i', '78701',
          'Austin', 'TX', 30.27, -97.74, 'ship_to_me', 12000, 3500, 1800)`;
      yield* scenario;
    }).pipe(
      Effect.provide([
        PgliteClient.layer({}),
        ConfigProvider.layer(ConfigProvider.fromUnknown({})),
      ]),
    ),
  );

/** What a page that was just loaded shows. */
const current = Effect.gen(function* () {
  const { bounties } = yield* listBountyBoard(
    { status: "all" },
    { id: BUYER.id, displayName: "Rob B." },
  );

  return bounties[0] ?? POSTED;
});

const change = Effect.fnUntraced(function* (terms: BountyTerms, who = BUYER, seen?: BountyTerms) {
  const { deliveryPreference, bountyCents, shippingCents } = seen ?? (yield* current);

  return yield* executeBountyCommand(who, {
    action: "change_terms",
    bountyId: BOUNTY,
    ...terms,
    seenTerms: { deliveryPreference, bountyCents, shippingCents },
  });
});

const offer = (seenTerms?: BountyTerms) =>
  executeBountyCommand(PULLER, {
    action: "submit_offer",
    bountyId: BOUNTY,
    offerCents: 12_000,
    shippingCents: 0,
    yardName: "Test Yard",
    etaDays: 2,
    seenTerms,
  });

const stored = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql`SELECT delivery_preference, bounty_cents, shipping_cents,
    platform_fee_cents FROM bounties.bounty`;

  return row;
});

test("the buyer changes price, shipping and delivery, with the same fee and no shipping on a pickup", () =>
  run(
    Effect.gen(function* () {
      expect(yield* change(EITHER)).toMatchObject({ ok: true, id: BOUNTY, status: "open" });
      expect(yield* stored).toEqual({
        delivery_preference: "either",
        bounty_cents: 20_000,
        shipping_cents: 5000,
        platform_fee_cents: 3000,
      });

      expect(yield* change({ ...EITHER, deliveryPreference: "local_pickup" })).toMatchObject({
        ok: true,
      });
      expect(yield* stored).toMatchObject({ shipping_cents: 0, platform_fee_cents: 3000 });
    }),
  ));

test("nobody else can change it, and nobody once it is closed", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const before = yield* stored;
      expect(yield* change(EITHER, PULLER)).toMatchObject({ ok: false, status: 403 });

      for (const status of ["claimed", "pulled", "shipped", "completed", "cancelled"]) {
        yield* sql`UPDATE bounties.bounty SET status = ${status}`;
        expect(yield* change(EITHER)).toMatchObject({ ok: false, status: 409 });
      }

      expect(yield* stored).toEqual(before);
    }),
  ));

test("an offer keeps the terms it was made on, and a withdrawn one frees them", () =>
  run(
    Effect.gen(function* () {
      const before = yield* stored;
      expect(yield* offer(POSTED)).toMatchObject({ ok: true });

      expect(yield* change(EITHER)).toMatchObject({
        ok: false,
        status: 409,
        message: expect.stringMatching(/Accept it, or cancel/u),
      });
      expect(yield* stored).toEqual(before);

      yield* executeBountyCommand(PULLER, { action: "withdraw_offer", bountyId: BOUNTY });
      expect(yield* change(EITHER)).toMatchObject({ ok: true });
    }),
  ));

test("an old tab cannot undo a later change, and saving the same thing twice is fine", () =>
  run(
    Effect.gen(function* () {
      const raised = { ...POSTED, bountyCents: 25_000 };
      expect(yield* change(raised, BUYER, POSTED)).toMatchObject({ ok: true });

      // The other tab only touched the delivery, but still shows the old price.
      expect(
        yield* change({ ...POSTED, deliveryPreference: "either" }, BUYER, POSTED),
      ).toMatchObject({
        ok: false,
        status: 409,
        message: expect.stringContaining("changed somewhere else"),
      });
      expect(yield* stored).toMatchObject({
        delivery_preference: "ship_to_me",
        bounty_cents: 25_000,
      });

      // Sent again because the first answer got lost.
      expect(yield* change(raised, BUYER, POSTED)).toMatchObject({ ok: true });
      expect(yield* stored).toMatchObject({ bounty_cents: 25_000 });
    }),
  ));

test("an offer on terms the buyer has changed since is not saved", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* change(EITHER);

      for (const seen of [
        POSTED,
        { ...EITHER, deliveryPreference: "ship_to_me" },
        { ...EITHER, bountyCents: 19_900 },
        { ...EITHER, shippingCents: 0 },
      ] as const)
        expect(yield* offer(seen)).toMatchObject({
          ok: false,
          status: 409,
          message: expect.stringContaining("your offer was not sent"),
        });

      expect(yield* sql`SELECT 1 FROM bounties.offer`).toEqual([]);
      expect(yield* offer(EITHER)).toMatchObject({ ok: true });
    }),
  ));

/** Collects who gets an email. Addresses in `broken` fail. */
function mailbox() {
  const sent: string[] = [];
  const texts: string[] = [];
  const broken = new Set<string>();

  const sender: PullerEmailSender = ({ to, text }) =>
    Effect.suspend(() => {
      if (broken.has(to)) return Effect.fail(new Error("mail is down"));

      sent.push(to.split("@")[0] ?? "");
      texts.push(text);

      return Effect.void;
    });

  return { sent, texts, broken, sender };
}

const setDelivery = Effect.fnUntraced(function* (to: DeliveryPreference) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE bounties.bounty SET delivery_preference = ${to}`;
});

/** Changes the delivery and tells whoever should hear about it. Returns how many emails went out. */
const deliver = Effect.fnUntraced(function* (
  from: DeliveryPreference,
  to: DeliveryPreference,
  sender: PullerEmailSender,
) {
  yield* setDelivery(to);

  return (yield* notifyPullersOfChange(BOUNTY, from, sender)).sent;
});

test("allowing pickup tells the pullers it opens the request to, once", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { sent, texts, sender } = mailbox();
      yield* notifyMatchingPullersForNewBounty(BOUNTY, sender);
      expect(sent).toEqual(["ships"]);

      // A new price alone reaches the same people.
      expect(yield* deliver("ship_to_me", "ship_to_me", sender)).toBe(0);

      expect(yield* deliver("ship_to_me", "either", sender)).toBe(1);
      expect(sent).toEqual(["ships", "meets"]);
      expect(texts[1]).toContain("changed how their part can be delivered");
      expect(texts[1]).not.toContain("A new part request");

      // Back and forth, also days later, never tells anyone again.
      for (let day = 0; day < 3; day += 1) {
        yield* sql`UPDATE bounties.puller_alert SET created_at = created_at - interval '2 days'`;
        yield* deliver("either", "ship_to_me", sender);
        yield* deliver("ship_to_me", "either", sender);
      }

      expect(sent).toEqual(["ships", "meets"]);
    }),
  ));

test("one request sends at most one round in a day, however often it changes", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { sent, sender } = mailbox();
      expect(yield* deliver("ship_to_me", "either", sender)).toBe(1);

      yield* sql`INSERT INTO bounties.puller_profile
        (user_id, display_name, home_zip, metro_area, state_abbr, lat, lng, frequent_yards, can_ship)
        VALUES ('meets-too', 'Meets', '78701', 'Austin', 'TX', 30.28, -97.73, 'Any yard', false)`;

      expect(yield* deliver("ship_to_me", "local_pickup", sender)).toBe(0);
      expect(sent).toEqual(["meets"]);

      yield* sql`UPDATE bounties.puller_alert SET created_at = now() - interval '25 hours'`;
      expect(yield* deliver("ship_to_me", "either", sender)).toBe(1);
      expect(sent).toEqual(["meets", "meets-too"]);
    }),
  ));

test("a request posted before the list was kept does not tell the same people again", () =>
  run(
    Effect.gen(function* () {
      const { sent, sender } = mailbox();
      yield* deliver("ship_to_me", "either", sender);
      expect(sent).toEqual(["meets"]);
    }),
  ));

test("a post that was interrupted and sent again tells everyone who was not told yet", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { sent, sender } = mailbox();

      yield* sql`INSERT INTO bounties.puller_profile
        (user_id, display_name, home_zip, metro_area, state_abbr, lat, lng, frequent_yards, can_ship)
        VALUES ('meets-too', 'Ships too', '78701', 'Austin', 'TX', 30.28, -97.73, 'Any yard', true)`;

      // Stops for good at the second email, like a Worker that is cut off.
      const cutOff: PullerEmailSender = (email) =>
        Effect.suspend(() => (sent.length > 0 ? Effect.interrupt : sender(email)));

      yield* notifyMatchingPullersForNewBounty(BOUNTY, cutOff).pipe(Effect.exit);
      expect(sent).toHaveLength(1);

      yield* notifyMatchingPullersForNewBounty(BOUNTY, sender);
      expect(sent.toSorted()).toEqual(["meets-too", "ships"]);
    }),
  ));

test("beyond fifty new pullers, the rest hear about the next change", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { sent, sender } = mailbox();

      yield* sql`INSERT INTO auth."user" (id, name, email, email_verified, created_at, updated_at)
        SELECT 'crowd-' || n, 'Crowd', 'crowd-' || n || '@example.invalid', true, now(), now()
        FROM generate_series(1, 69) AS n`;

      yield* sql`INSERT INTO bounties.puller_profile
        (user_id, display_name, home_zip, metro_area, state_abbr, lat, lng, frequent_yards, can_ship)
        SELECT 'crowd-' || n, 'Crowd', '78701', 'Austin', 'TX', 30.28, -97.73, 'Any yard', false
        FROM generate_series(1, 69) AS n`;

      expect(yield* deliver("ship_to_me", "either", sender)).toBe(50);

      yield* sql`UPDATE bounties.puller_alert SET created_at = now() - interval '25 hours'`;
      yield* deliver("either", "ship_to_me", sender);
      expect(yield* deliver("ship_to_me", "either", sender)).toBe(20);
      expect(new Set(sent).size).toBe(70);
    }),
  ));

test("an email that failed is not counted as told, and posting twice tells nobody twice", () =>
  run(
    Effect.gen(function* () {
      const { sent, broken, sender } = mailbox();
      broken.add("ships@example.invalid");
      expect(yield* notifyMatchingPullersForNewBounty(BOUNTY, sender)).toMatchObject({ failed: 1 });

      broken.clear();
      yield* notifyMatchingPullersForNewBounty(BOUNTY, sender);
      yield* notifyMatchingPullersForNewBounty(BOUNTY, sender);
      expect(sent).toEqual(["ships"]);
    }),
  ));

test("before its migration, posting still tells pullers and changing works without telling anyone", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { sent, sender } = mailbox();
      yield* sql`DROP TABLE bounties.puller_alert`;

      yield* notifyMatchingPullersForNewBounty(BOUNTY, sender);
      expect(sent).toEqual(["ships"]);
      expect(yield* change(EITHER)).toMatchObject({ ok: true });
      expect(yield* notifyPullersOfChange(BOUNTY, "ship_to_me", sender)).toMatchObject({ sent: 0 });
    }),
  ));
