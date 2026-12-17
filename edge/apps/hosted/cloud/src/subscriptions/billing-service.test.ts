import { expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { ConfigProvider, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { billingOverview, checkout, portal } from "./billing-service.ts";

const runInPreviewDb = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE SCHEMA billing`;
        yield* sql`CREATE TABLE billing.stripe_customer (
          user_id text PRIMARY KEY,
          customer_id text NOT NULL,
          live boolean NOT NULL,
          overview text NOT NULL,
          paid_until timestamptz
        )`;
        yield* sql`CREATE TABLE billing.polar_customer (
          user_id text PRIMARY KEY,
          tier text NOT NULL
        )`;
        yield* sql`INSERT INTO billing.polar_customer (user_id, tier) VALUES ('u-full', 'full'), ('u-lite', 'lite'), ('u-free', 'free')`;
        yield* sql`INSERT INTO billing.stripe_customer (user_id, customer_id, live, overview, paid_until)
          VALUES ('u-stripe', 'cus_123', true, 'active-lite', now() - interval '1 day')`;

        return yield* effect;
      }).pipe(
        Effect.provide(PgliteClient.layer({})),
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ JUNKYARD_PREVIEW_WRITES: "true" })),
        ),
      ),
    ),
  );

test("preview billing resolves tiers from the isolated branch DB and disables checkout/portal", async () => {
  const result = await runInPreviewDb(
    Effect.gen(function* () {
      return {
        full: yield* billingOverview("u-full"),
        lite: yield* billingOverview("u-lite"),
        free: yield* billingOverview("u-free"),
        unknown: yield* billingOverview("u-new"),
        stripe: yield* billingOverview("u-stripe"),
        checkoutStripe: yield* checkout({ id: "u-new", email: "new@example.com" }, "stripe", {
          tier: "full",
          interval: "monthly",
        }),
        checkoutPolar: yield* checkout({ id: "u-new", email: "new@example.com" }, "polar", {
          tier: "lite",
          interval: "annual",
        }),
        portalUrl: yield* portal("u-full"),
      };
    }),
  );

  expect(result).toEqual({
    full: "active-full",
    lite: "active-lite",
    free: "checkout-paused",
    unknown: "checkout-paused",
    stripe: "active-lite",
    checkoutStripe: null,
    checkoutPolar: null,
    portalUrl: null,
  });
});
