import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Redacted, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { betterAuth } from "legacy-better-auth/minimal";
import { memoryAdapter } from "legacy-better-auth/adapters/memory";
import { accountSession } from "../src/account/session.ts";

const now = new Date();
const fixture = { user: [], account: [], session: [], verification: [] };
const secret = crypto.randomUUID() + crypto.randomUUID();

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
      assert.equal(yield* lookup(""), null);
      assert.equal(yield* lookup(cookie + "bad-signature"), null);
      assert.equal(yield* accountSession(cookie, Redacted.make(crypto.randomUUID())), null);
      yield* sql`UPDATE auth.session SET expires_at=now()-interval '1 second' WHERE id=${row.id}`;
      assert.equal(yield* lookup(cookie), null);

      const [preserved] =
        yield* sql`SELECT count(*)::integer AS n FROM auth.session WHERE id=${row.id} AND updated_at=${now}`;

      assert.equal(preserved?.n, 1);
      yield* sql`DELETE FROM auth.session WHERE id=${row.id}`;
      assert.equal(yield* lookup(cookie), null);
      yield* sql`DROP TABLE auth.session`;
      assert.ok(Result.isFailure(yield* Effect.result(lookup(cookie))));
    }).pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })));
  }),
);

console.log(
  "Verified a legacy-issued account cookie, guest, signer, expiration, revocation and database failure.",
);
