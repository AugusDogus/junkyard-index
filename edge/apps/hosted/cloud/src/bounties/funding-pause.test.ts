import { afterAll, expect, spyOn, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { createHmac } from "node:crypto";
import { bountyFundingPaused } from "@junkyard-index/hosted-cloud-web/bounties";
import { ConfigProvider, Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { startBountyEscrowCheckout } from "./service.ts";
import { bountyStripeConnectKey } from "./stripe-connect.ts";

const secret = "funding-pause-test-secret";
const bounty = "11111111-1111-4111-8111-111111111111";
const requests: string[] = [];

const stripe = spyOn(globalThis, "fetch").mockImplementation(
  Object.assign(
    async (input: RequestInfo | URL) => {
      requests.push(new URL(input instanceof Request ? input.url : String(input)).pathname);

      return Response.json({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    },
    { preconnect: globalThis.fetch.preconnect },
  ),
);

afterAll(() => stripe.mockRestore());

const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    [bountyStripeConnectKey]: JSON.stringify({
      enabled: true,
      secretKey: "sk_test_fixture",
      webhookSecret: "whsec_fixture",
    }),
  }),
);

const cookie =
  "__Secure-better-auth.session_token=" +
  encodeURIComponent("buyer." + createHmac("sha256", secret).update("buyer").digest("base64"));

const fund = (paused?: boolean) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createAuth;
      yield* createBountyBoard;
      yield* sql`INSERT INTO auth."user"(id,name,email) VALUES
        ('buyer','Buyer','buyer@example.invalid'),('puller','Puller','puller@example.invalid')`;
      yield* sql`INSERT INTO auth.session(id,token,user_id,expires_at,updated_at)
        VALUES('s','buyer','buyer',now()+interval '1 day',now())`;
      yield* sql`INSERT INTO bounties.bounty(id,buyer_user_id,buyer_display_name,claimed_by_user_id,status,
          part_name,year_min,year_max,make,model,destination_zip,bounty_cents,platform_fee_cents)
        VALUES(${bounty}::uuid,'buyer','Buyer','puller','claimed','Oil pump',2006,2006,'Subaru','Tribeca','60448',10000,1500)`;

      const result = yield* startBountyEscrowCheckout(
        cookie,
        bounty,
        "https://junkyardindex.com",
        Redacted.make(secret),
        paused,
      );

      const [row] = yield* sql`SELECT status, escrow_status FROM bounties.bounty`;

      return { result, row };
    }).pipe(Effect.provide(PgliteClient.layer({})), Effect.provide(config)),
  );

test("a funding pause refuses the checkout before Stripe or the bounty changes", async () => {
  requests.length = 0;
  const { result, row } = await fund(true);

  expect(result).toMatchObject({ ok: false, status: 503 });
  expect(!result.ok && result.message).toContain("nothing was charged");
  expect(requests).toEqual([]);
  expect(row).toEqual({ status: "claimed", escrow_status: "unfunded" });
});

test("funding is not paused by default", async () => {
  requests.length = 0;
  const { result, row } = await fund();

  expect(bountyFundingPaused).toBe(false);
  expect(result).toMatchObject({ ok: true });
  expect(requests).toEqual(["/v1/checkout/sessions"]);
  expect(row).toEqual({ status: "claimed", escrow_status: "checkout_pending" });
});
