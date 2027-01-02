import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { ConfigProvider, Effect, ManagedRuntime, Redacted, Result } from "effect";
import { SqlClient } from "effect/sql";
import { createHmac } from "node:crypto";
import { createAlertHandoff } from "../migrations/alert-handoff.ts";
import { createAlertInbox } from "../migrations/alert-inbox.ts";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { createBillingHandoff } from "../migrations/billing-handoff.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createDemandIntake } from "../migrations/demand-intake.ts";
import { createFormInbox } from "../migrations/form-inbox.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import { createStripeBilling } from "../migrations/stripe.ts";
import { createYardOs } from "../migrations/yard-os.ts";
import { revokeYardMember } from "../yard-os/service.ts";
import { mutateAccountSettings } from "./settings-service.ts";

const secret = "delete-account-test-secret";
const digest = "a".repeat(64);

const db = ManagedRuntime.make(PgliteClient.layer());

const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    JUNKYARD_STRIPE_BILLING: JSON.stringify({
      secretKey: "sk_test_fixture",
      webhookSecret: "whsec_fixture",
      portalConfiguration: "bpc_fixture",
      checkout: true,
      prices: {
        liteMonthly: "price_lm",
        liteAnnual: "price_la",
        fullMonthly: "price_fm",
        fullAnnual: "price_fa",
      },
    }),
  }),
);

const stripeCalls: string[] = [];
let stripeDown = false;
let stripe: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | null = null;

function installStripeFetch() {
  return spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = init?.method ?? "GET";
        stripeCalls.push(method + " " + url.pathname);

        if (url.pathname === "/v1/checkout/sessions")
          return Response.json({ data: [], has_more: false });

        const customer = url.searchParams.get("customer") ?? "cus_leaver";

        if (method === "DELETE")
          return stripeDown
            ? new Response(null, { status: 500 })
            : Response.json({ id: "sub_leaver", customer, status: "canceled" });

        return Response.json({
          has_more: false,
          data: [
            {
              id: "sub_leaver",
              customer,
              status: "active",
              cancel_at_period_end: false,
              items: {
                has_more: false,
                data: [
                  {
                    current_period_end: Math.floor(Date.now() / 1000) + 86_400,
                    price: { id: "price_fm" },
                  },
                ],
              },
            },
          ],
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
}

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => db.runPromise(effect);

const query = (statement: string) =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql.unsafe<Readonly<Record<string, string | null>>>(statement);
    }),
  );

const deleteAccount = (userId: string) => {
  const signature = createHmac("sha256", secret).update(userId).digest("base64");

  const cookie =
    "__Secure-better-auth.session_token=" + encodeURIComponent(`${userId}.${signature}`);

  return run(
    mutateAccountSettings(cookie, Redacted.make(secret), { kind: "delete_account" }).pipe(
      Effect.provide(config),
    ),
  );
};

beforeAll(
  () =>
    run(
      Effect.gen(function* () {
        yield* createInventory;
        yield* createSearch;
        yield* createCrawlerPublication;
        yield* createAuth;
        yield* createFormInbox;
        yield* createAlertPreferences;
        yield* createAlertHandoff;
        yield* createBillingHandoff;
        yield* createAlertInbox;
        yield* createStripeBilling;
        yield* createDemandIntake;
        yield* createBountyBoard;
        yield* addOfferDeliveryMethod;
        yield* createYardOs;
      }),
    ),
  30_000,
);

beforeEach(async () => {
  stripeCalls.length = 0;
  stripeDown = false;
  stripe = installStripeFetch();
  await query(`TRUNCATE auth."user", yard_os.yard_profile CASCADE`);
  await query(`INSERT INTO auth."user"(id, name, email) VALUES
    ('leaver', 'Leaver', 'leaver@example.invalid'), ('stayer', 'Stayer', 'stayer@example.invalid')`);
  await query(`INSERT INTO auth.session(id, token, user_id, expires_at, updated_at) VALUES
    ('leaver', 'leaver', 'leaver', now() + interval '1 day', now()),
    ('stayer', 'stayer', 'stayer', now() + interval '1 day', now())`);
  await query(`INSERT INTO billing.stripe_customer(user_id, customer_id, live, overview)
    VALUES ('leaver', 'cus_leaver', false, 'none')`);
});

afterEach(() => {
  stripe?.mockRestore();
  stripe = null;
});

afterAll(async () => {
  stripe?.mockRestore();
  stripe = null;
  await db.dispose();
});

const seedYard = () =>
  query(`INSERT INTO yard_os.yard_profile(id, slug, name, service_type, city, state)
    VALUES ('yard', 'circus', 'Circus Auto Parts', 'self_service', 'Riverdale', 'IL')`);

const join = (userId: string, role: string, status = "active") =>
  query(`INSERT INTO yard_os.yard_membership(id, yard_id, user_id, role, status)
    VALUES ('m-${userId}', 'yard', '${userId}', '${role}', '${status}')`);

const seedYardRecords = async () => {
  await query(`INSERT INTO yard_os.yard_invite(id, yard_id, token_hash, role, invited_by, expires_at)
    VALUES ('sent', 'yard', '${digest}', 'intake', 'leaver', now() + interval '1 day')`);
  await query(`INSERT INTO yard_os.yard_invite(
      id, yard_id, token_hash, role, invited_by, expires_at, accepted_by, accepted_at
    ) VALUES ('accepted', 'yard', '${"b".repeat(64)}', 'intake', 'stayer', now(), 'leaver', now())`);
  await query(`INSERT INTO yard_os.intake_vehicle(
      id, yard_id, vin, status, year, make, model, decode_source, client_idempotency_key, created_by
    ) VALUES ('car', 'yard', '1HGCM82633A004352', 'on_lot', 2003, 'Honda', 'Accord', 'manual', 'key', 'leaver')`);
  await query(`INSERT INTO yard_os.intake_photo(
      id, intake_vehicle_id, yard_id, sha256, r2_key, content_type, bytes, sort_order, created_by
    ) VALUES ('photo', 'car', 'yard', '${digest}', 'donor-photos/a', 'image/jpeg', 10, 0, 'leaver')`);
  await query(`INSERT INTO yard_os.intake_event(id, yard_id, intake_vehicle_id, vin, event_type, actor_user_id)
    VALUES ('event', 'yard', 'car', '1HGCM82633A004352', 'checked_in', 'leaver'),
      ('other', 'yard', 'car', '1HGCM82633A004352', 'row_moved', 'stayer')`);
};

const yardActors = () =>
  query(`SELECT 'invite ' || id AS record, invited_by || ',' || coalesce(accepted_by, '') AS actor FROM yard_os.yard_invite
    UNION ALL SELECT 'vehicle ' || id, created_by FROM yard_os.intake_vehicle
    UNION ALL SELECT 'photo ' || id, created_by FROM yard_os.intake_photo
    UNION ALL SELECT 'event ' || id, actor_user_id FROM yard_os.intake_event
    ORDER BY record`);

const accounts = async () =>
  (await query(`SELECT id FROM auth."user" ORDER BY id`)).map((r) => r.id);

test("deleting a yard member keeps the yard's records under a deleted-user account", async () => {
  await seedYard();
  await join("leaver", "owner");
  await join("stayer", "manager");
  await seedYardRecords();

  expect(await deleteAccount("leaver")).toEqual({ ok: true, deleted: true });
  expect(stripeCalls).toContain("DELETE /v1/subscriptions/sub_leaver");
  expect(await accounts()).toEqual(["deleted-user", "stayer"]);
  expect(await yardActors()).toEqual([
    { record: "event event", actor: "deleted-user" },
    { record: "event other", actor: "stayer" },
    { record: "invite accepted", actor: "stayer,deleted-user" },
    { record: "invite sent", actor: "deleted-user," },
    { record: "photo photo", actor: "deleted-user" },
    { record: "vehicle car", actor: "deleted-user" },
  ]);
});

test("the only active member of a yard is refused before billing is touched", async () => {
  await seedYard();
  await join("leaver", "owner");
  await join("stayer", "manager", "revoked");
  await seedYardRecords();
  const before = await yardActors();

  expect(await deleteAccount("leaver")).toEqual({
    ok: false,
    status: 409,
    error:
      "You are the only member of Circus Auto Parts. Invite another owner in Yard OS, or contact support to close the yard, then delete your account. Your account and billing have not changed.",
  });
  expect(stripeCalls).toEqual([]);
  expect(await accounts()).toEqual(["leaver", "stayer"]);
  expect(await yardActors()).toEqual(before);
});

test("someone who already left a yard can delete their account", async () => {
  await seedYard();
  await join("leaver", "intake", "revoked");
  await join("stayer", "owner");
  await seedYardRecords();

  expect(await deleteAccount("leaver")).toEqual({ ok: true, deleted: true });
  expect(await accounts()).toEqual(["deleted-user", "stayer"]);
});

test("a failed billing cancellation keeps the account and its yard records", async () => {
  await seedYard();
  await join("leaver", "owner");
  await join("stayer", "owner");
  await seedYardRecords();
  await query(`INSERT INTO alerts.saved_search(id, user_id, name, query, filters)
    VALUES ('search', 'leaver', 'Accords', '', '{}')`);
  const before = await yardActors();
  stripeDown = true;

  expect(await deleteAccount("leaver")).toMatchObject({ ok: false, status: 503 });
  expect(await accounts()).toEqual(["leaver", "stayer"]);
  expect(await yardActors()).toEqual(before);
  expect(await query(`SELECT id FROM alerts.saved_search`)).toEqual([{ id: "search" }]);

  stripeDown = false;
  expect(await deleteAccount("leaver")).toEqual({ ok: true, deleted: true });
});

test("the second of two members cannot leave the yard empty", async () => {
  await seedYard();
  await join("leaver", "owner");
  await join("stayer", "owner");

  expect(await deleteAccount("leaver")).toEqual({ ok: true, deleted: true });
  expect(await deleteAccount("stayer")).toMatchObject({ ok: false, status: 409 });
});

test("the member who remains after a deletion cannot be revoked", async () => {
  await seedYard();
  await join("leaver", "owner");
  await join("stayer", "intake");
  expect(await deleteAccount("leaver")).toEqual({ ok: true, deleted: true });

  const admin = { userId: "admin", email: "admin@example.invalid", name: "Admin", isAdmin: true };

  const revoked = await run(
    Effect.result(revokeYardMember(admin, { yardId: "yard", memberId: "m-stayer" })),
  );

  expect(Result.isFailure(revoked) && revoked.failure).toMatchObject({
    status: 400,
    message: "Cannot revoke the last active member of a yard.",
  });
});

const seedBounty = async (buyer: string, puller: string | null, status: string, escrow: string) => {
  await query(`INSERT INTO bounties.bounty(
      buyer_user_id, buyer_display_name, claimed_by_user_id, status, escrow_status, part_name,
      year_min, year_max, make, model, destination_zip, bounty_cents, platform_fee_cents
    ) VALUES (
      '${buyer}', 'Buyer', ${puller ? `'${puller}'` : "NULL"}, '${status}', '${escrow}', 'Oil pump',
      2006, 2006, 'Subaru', 'Tribeca', '60448', 10000, 1500
    )`);
};

const bounties = () =>
  query(`SELECT buyer_user_id, claimed_by_user_id, escrow_status FROM bounties.bounty`);

const checkoutRefusal =
  "A payment for your “Oil pump” bounty can still go through. Try again once its checkout expires, within 24 hours, or contact support. Your account and billing have not changed.";

const buyerRefusal =
  "The payment for your “Oil pump” bounty is not settled. Confirm delivery once the part arrives, or contact support to cancel the bounty for a refund. Your account and billing have not changed.";

const pullerRefusal =
  "You are the puller on the “Oil pump” bounty and its payment is not settled. Finish the delivery and release your payout, or contact support to leave the bounty. Your account and billing have not changed.";

for (const [status, escrow] of [
  ["claimed", "checkout_pending"],
  ["cancelled", "checkout_pending"],
  ["claimed", "funded_held"],
  ["shipped", "funded_held"],
  ["cancelled", "funded_held"],
  ["completed", "ready_for_payout"],
] as const) {
  test(`a ${status} bounty with ${escrow} escrow blocks deleting either side`, async () => {
    await seedBounty("leaver", "stayer", status, escrow);
    const before = await bounties();
    const buyer = await deleteAccount("leaver");
    const puller = await deleteAccount("stayer");

    expect(buyer).toEqual({
      ok: false,
      status: 409,
      error: escrow === "checkout_pending" ? checkoutRefusal : buyerRefusal,
    });
    expect(puller).toEqual({ ok: false, status: 409, error: pullerRefusal });
    expect(stripeCalls).toEqual([]);
    expect(await accounts()).toEqual(["leaver", "stayer"]);
    expect(await bounties()).toEqual(before);
  });
}

for (const [status, escrow] of [
  ["open", "unfunded"],
  ["claimed", "unfunded"],
  ["completed", "payout_released"],
  ["cancelled", "refunded"],
] as const) {
  test(`a ${status} bounty with ${escrow} escrow does not block deletion`, async () => {
    await seedBounty("leaver", status === "open" ? null : "stayer", status, escrow);

    expect(await deleteAccount("leaver")).toEqual({ ok: true, deleted: true });
    expect(await accounts()).toEqual(["stayer"]);
  });
}

for (const status of ["claimed", "pulled"] as const) {
  test(`an unpaid ${status} bounty reopens for other pullers when its puller leaves`, async () => {
    await seedBounty("stayer", "leaver", status, "unfunded");
    await query(`UPDATE bounties.bounty SET claimed_by_name = 'Leaver', claimed_at = now(),
      accepted_offer_id = gen_random_uuid(), proof_photo_url = '/photo', proof_notes = 'Clean',
      pulled_at = now()`);

    expect(await deleteAccount("leaver")).toEqual({ ok: true, deleted: true });
    expect(
      await query(`SELECT status, escrow_status, claimed_by_user_id, claimed_by_name, claimed_at,
        accepted_offer_id, proof_photo_url, proof_notes, pulled_at FROM bounties.bounty`),
    ).toEqual([
      {
        status: "open",
        escrow_status: "unfunded",
        claimed_by_user_id: null,
        claimed_by_name: null,
        claimed_at: null,
        accepted_offer_id: null,
        proof_photo_url: null,
        proof_notes: null,
        pulled_at: null,
      },
    ]);
  });
}

test("a bounty the puller already shipped or finished keeps its history when they leave", async () => {
  await seedBounty("stayer", "leaver", "shipped", "unfunded");
  await seedBounty("stayer", "leaver", "completed", "payout_released");
  await seedBounty("stayer", "leaver", "cancelled", "unfunded");

  expect(await deleteAccount("leaver")).toEqual({ ok: true, deleted: true });
  expect(await query(`SELECT status FROM bounties.bounty ORDER BY status`)).toEqual([
    { status: "cancelled" },
    { status: "completed" },
    { status: "shipped" },
  ]);
});

test("someone else's held bounty does not block deletion", async () => {
  await seedBounty("stayer", null, "claimed", "funded_held");

  expect(await deleteAccount("leaver")).toEqual({ ok: true, deleted: true });
  expect(await bounties()).toHaveLength(1);
});

test("deleting an account without yard records adds no deleted-user account", async () => {
  expect(await deleteAccount("leaver")).toEqual({ ok: true, deleted: true });
  expect(await accounts()).toEqual(["stayer"]);
});

// Deletion clears these columns itself. A new reference to auth."user" without
// ON DELETE CASCADE or SET NULL would fail after billing has stopped.
test("deletion handles every reference that would block removing a user", async () => {
  const blocking = await query(`SELECT c.conrelid::regclass::text || '.' || a.attname AS reference
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.contype = 'f' AND c.confrelid = 'auth."user"'::regclass AND c.confdeltype IN ('a', 'r')
    ORDER BY reference`);

  expect(blocking.map((row) => row.reference)).toEqual([
    "billing.stripe_customer.user_id",
    "yard_os.intake_event.actor_user_id",
    "yard_os.intake_photo.created_by",
    "yard_os.intake_vehicle.created_by",
    "yard_os.yard_invite.accepted_by",
    "yard_os.yard_invite.invited_by",
  ]);
});
