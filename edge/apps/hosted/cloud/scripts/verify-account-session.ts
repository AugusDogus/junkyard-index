import { verifyMapPreference } from "./verify-map-preference.ts";
import {
  verifyPolarSubscriber,
  verifyStripeWorker,
  verifySubscribeWorker,
} from "./verify-subscribe-worker.ts";
import { verifyFormWorker } from "./verify-form-worker.ts";
import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Redacted, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { betterAuth } from "legacy-better-auth/minimal";
import { memoryAdapter } from "legacy-better-auth/adapters/memory";
import { accountSession } from "../src/account/session.ts";

const now = new Date();
const fixture = { user: [], account: [], session: [], verification: [] };
const secret = process.env.ACCOUNT_FIXTURE_SIGNER ?? crypto.randomUUID() + crypto.randomUUID();
const port = process.env.ACCOUNT_FIXTURE_PORT;

const viewer = async (header: string, expected: "guest" | "account" | 503) => {
  if (!port) return;
  const url = new URL("http://127.0.0.1/api/dashboard/viewer?kind=account");
  url.port = port;

  const response = await fetch(url, {
    redirect: "manual",
    headers: {
      authorization: "Bearer " + process.env.ACCOUNT_FIXTURE_KEY,
      cookie: header,
      "x-user-id": "fixture",
    },
  });

  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.status, expected === 503 ? 503 : 200);

  if (expected !== 503) assert.deepEqual(await response.json(), { kind: expected });
  else assert.equal(await response.text(), "");
};

const issued = betterAuth({
  database: memoryAdapter(fixture),
  baseURL: "https://junkyardindex.com",
  secret,
  emailAndPassword: { enabled: true },
  advanced: { useSecureCookies: true },
});

const response = await issued.api.signUpEmail({
  body: { email: "fixture@example.invalid", name: "Fixture", password: crypto.randomUUID() },
  asResponse: true,
});

assert.equal(response.status, 200);

const cookie = response.headers
  .getSetCookie()
  .find((value) => value.startsWith("__Secure-better-auth.session_token="))
  ?.split(";")[0];

assert.ok(cookie);

const row = Schema.decodeUnknownSync(
  Schema.Tuple([
    Schema.Struct({
      id: Schema.String,
      userId: Schema.String,
      token: Schema.String,
    }),
  ]),
)(fixture.session)[0];

await Effect.runPromise(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO auth."user" (id,name,email) VALUES (${row.userId},'Fixture','fixture@example.invalid')`;
      yield* sql`INSERT INTO auth.session (id,user_id,token,updated_at,expires_at) VALUES (${row.id},${row.userId},${row.token},${now},now()+interval '5 days')`;
      const lookup = (input: string) => accountSession(input, Redacted.make(secret));
      assert.equal(yield* lookup(cookie), row.userId);

      if (port) {
        const key = yield* Config.String("ACCOUNT_FIXTURE_KEY");
        yield* verifyMapPreference(port, key, cookie, row.userId);
        yield* Effect.promise(() => verifySubscribeWorker(port, key, cookie));
        const stripePort = yield* Config.String("STRIPE_FIXTURE_PORT");
        yield* sql`INSERT INTO auth."user" (id,name,email) VALUES ('polar-owner','Polar','polar@example.invalid')`;
        yield* sql`UPDATE auth.session SET user_id='polar-owner' WHERE id=${row.id}`;
        yield* Effect.promise(() => verifyPolarSubscriber(stripePort, cookie));
        assert.deepEqual(yield* sql`SELECT user_id FROM billing.stripe_customer`, []);
        yield* sql`INSERT INTO auth."user" (id,name,email) VALUES ('stripe-owner','Stripe','stripe@example.invalid')`;
        yield* sql`UPDATE auth.session SET user_id='stripe-owner' WHERE id=${row.id}`;
        yield* Effect.promise(() => verifyStripeWorker(stripePort, cookie));
        assert.deepEqual(yield* sql`SELECT id FROM auth."user" WHERE id='stripe-owner'`, []);
        assert.deepEqual(yield* sql`SELECT user_id FROM billing.stripe_customer`, []);
        assert.equal(yield* lookup(cookie), null);
        yield* sql`INSERT INTO auth.session (id,user_id,token,updated_at,expires_at) VALUES (${row.id},${row.userId},${row.token},${now},now()+interval '5 days')`;
        yield* Effect.promise(() => verifyFormWorker(port, key, cookie));
        assert.deepEqual(yield* sql`SELECT name,email,message FROM form_test_inbox.contact`, [
          {
            name: "Contact Fixture",
            email: "contact@example.invalid",
            message: "Fixture inbox entry.",
          },
        ]);
        assert.deepEqual(
          yield* sql`SELECT count(*)::integer AS count FROM form_test_inbox.yard_request WHERE user_id=${row.userId} AND website='https://site.example/'`,
          [{ count: 3 }],
        );
        assert.deepEqual(
          yield* sql`SELECT count(*)::integer AS count FROM form_test_inbox.yard_request WHERE user_id IS NULL`,
          [{ count: 1 }],
        );
      }

      yield* Effect.promise(async () => {
        await viewer(cookie, "account");
        await viewer("tracking=unused; " + cookie, "account");
        await viewer(cookie + "; " + cookie, "guest");
        await viewer("__Secure-better-auth.session_data=fixture", "guest");
        await viewer(cookie + "bad-signature", "guest");
        await viewer("", "guest");
      });
      assert.equal(yield* lookup(""), null);
      assert.equal(yield* lookup(cookie + "bad-signature"), null);
      assert.equal(yield* accountSession(cookie, Redacted.make(crypto.randomUUID())), null);
      yield* sql`UPDATE auth.session SET expires_at=now()-interval '1 second' WHERE id=${row.id}`;
      assert.equal(yield* lookup(cookie), null);
      yield* Effect.promise(() => viewer(cookie, "guest"));

      const [preserved] =
        yield* sql`SELECT count(*)::integer AS n FROM auth.session WHERE id=${row.id} AND updated_at=${now}`;

      assert.equal(preserved?.n, 1);
      yield* sql`DELETE FROM auth.session WHERE id=${row.id}`;
      assert.equal(yield* lookup(cookie), null);
      yield* Effect.promise(() => viewer(cookie, "guest"));
      yield* sql`DROP TABLE auth.session`;
      assert.ok(Result.isFailure(yield* Effect.result(lookup(cookie))));
      yield* Effect.promise(() => viewer(cookie, 503));
    }).pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })));
  }),
);

console.log(
  "Verified a legacy-issued account cookie, guest, signer, expiration, revocation and database failure.",
);
