import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { captureInboxGroup } from "../src/alert-inbox/capture.ts";

const clock = Date.parse("2026-11-30T20:00:00Z");
const user = "fixture-owner";

const payload = (id: string) =>
  JSON.stringify({
    searchId: id,
    searchName: "Fixture",
    query: "",
    searchUrl: "https://test-inbox.invalid/search",
    match: { count: 2, previewVehicles: [] },
  });

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SCHEMA auth_transfer`;
  yield* sql`CREATE TABLE auth_transfer.baseline(singleton boolean PRIMARY KEY, generation text NOT NULL)`;
  yield* sql`INSERT INTO auth_transfer.baseline VALUES(true,'auth')`;
  yield* sql`INSERT INTO auth."user"(id,name,email,discord_app_installed,discord_id)
    VALUES(${user},'Fixture','real-recipient@example.invalid',true,'fake-discord-id')`;
  yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,discord_alerts_enabled)
    VALUES ('a',${user},'Fixture','','{}',true,true),('b',${user},'Second','','{}',true,true)`;
  yield* sql`INSERT INTO alerts.search_alert_check VALUES('legacy','2026-11-30','complete',now(),NULL,now(),now(),now())`;
  yield* sql`INSERT INTO billing.polar_generation VALUES(true,'production','org',repeat('f',64),'2026-11-29','2026-11-30T10:00Z')`;
  yield* sql`INSERT INTO billing.operation_generation VALUES(true,'billing','auth',repeat('a',64))`;
  yield* sql`INSERT INTO billing.polar_admission_base VALUES(true,'legacy','production','org',repeat('f',64),repeat('a',64),'auth','billing',repeat('b',64))`;
  yield* sql`INSERT INTO billing.polar_customer(user_id,customer_id,tier) VALUES(${user},'fake-customer','full')`;
  yield* sql`INSERT INTO inventory.search_visibility VALUES(true,${clock},'[]','[{"source":"pyp","publishedAt":null}]')`;

  const seed = (
    id: string,
    search: string,
    channel: "email" | "discord",
    seq: number,
    body: string,
  ) =>
    sql`INSERT INTO alerts.search_notification_intent(id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,
      search_match_version,channel_config_version,payload) VALUES (${id},'legacy',${seq},${search},${user},${channel},1,1,${body})`;

  yield* seed("initial", "a", "email", 1, payload("a"));
  yield* seed("partial", "b", "email", 2, "{");
  yield* seed("discord-a", "a", "discord", 1, payload("a"));
  yield* seed("discord-b", "b", "discord", 2, payload("b"));
  yield* sql`INSERT INTO alerts.transfer_generation VALUES(true,'alerts','auth','digest',1,1,0,0)`;
  assert.deepEqual(yield* captureInboxGroup("email", clock), {
    claimed: 2,
    captured: 1,
    cancelled: 1,
    retried: 0,
  });
  assert.deepEqual(yield* captureInboxGroup("discord", clock), {
    claimed: 2,
    captured: 2,
    cancelled: 0,
    retried: 0,
  });
  assert.equal((yield* captureInboxGroup("email", clock)).claimed, 0);

  const receipts = yield* sql<{
    channel: string;
    body: string;
    digest: string;
  }>`SELECT channel,message::text AS body,
    entitlement_digest AS digest FROM alerts.inbox_receipt ORDER BY channel`;

  assert.equal(receipts.length, 3);

  for (const r of receipts) {
    assert.equal(r.digest, "f".repeat(64));
    assert.doesNotMatch(r.body, /real-recipient|fake-discord-id|fake-customer/u);

    if (r.channel === "email") assert.match(r.body, /Daily saved search update: 2 new vehicles/u);
    else assert.match(r.body, /"enforce_nonce": true/u);
  }

  assert.deepEqual(
    yield* sql`SELECT status FROM alerts.search_notification_intent WHERE status <> 'pending'`,
    [],
  );
  assert.deepEqual(yield* sql`SELECT ordinal FROM alerts.transfer_event`, []);
  assert.deepEqual(yield* sql`SELECT channel FROM alerts.search_notification_delivery`, []);

  const tomorrow = clock + 86_400_000;
  yield* seed("later", "a", "email", 3, payload("a"));
  yield* sql`UPDATE billing.polar_admission_base SET auth_generation='unmatched'`;
  assert.deepEqual(yield* captureInboxGroup("email", tomorrow), {
    claimed: 1,
    captured: 0,
    cancelled: 0,
    retried: 1,
  });
  yield* sql`UPDATE billing.polar_admission_base SET auth_generation='auth'`;
  yield* sql`UPDATE billing.polar_customer SET tier='lite' WHERE user_id=${user}`;
  assert.equal((yield* captureInboxGroup("email", tomorrow + 7_199_999)).claimed, 0);
  assert.deepEqual(yield* captureInboxGroup("email", tomorrow + 7_200_000), {
    claimed: 1,
    captured: 0,
    cancelled: 1,
    retried: 0,
  });
  yield* seed("collision", "b", "email", 4, payload("b"));
  yield* sql`UPDATE billing.polar_customer SET tier='full' WHERE user_id=${user}`;
  yield* sql`UPDATE alerts.search_notification_intent SET delivery_group_id='collision' WHERE id='collision'`;
  yield* sql`INSERT INTO alerts.inbox_receipt(channel,delivery_key,message,entitlement_digest,entitlement_as_of)
    VALUES('email','collision','{}',repeat('f',64),now())`;
  assert(Result.isFailure(yield* Effect.result(captureInboxGroup("email", tomorrow + 7_200_000))));
  assert.deepEqual(
    yield* sql`SELECT status FROM alerts.inbox_state WHERE publication_sequence=4`,
    [],
  );
  yield* Effect.logInfo(
    "Verified private email and Discord captures, rollback isolation, invalid payloads, receipts, retry, and paid access revocation.",
  );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const socket = yield* Config.String("TEST_PG_SOCKET").pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/u)),
        ),
      ),
    );

    yield* verify.pipe(
      Effect.provide(
        PgClient.layer({
          path: socket + "/.s.PGSQL.5432",
          database: "postgres",
          maxConnections: 1,
          prepare: false,
        }),
      ),
    );
  }),
);
