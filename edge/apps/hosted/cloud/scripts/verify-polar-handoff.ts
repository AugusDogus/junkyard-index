import { verifyCandidateCanonical } from "./verify-polar-canonical.ts";
import { verifyLegacyReceipt } from "./verify-polar-legacy-receipt.ts";
import type { PolarEvent } from "../src/subscriptions/polar-event.ts";
import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { importPolarReceipt } from "../../../../packages/oracles/src/import-polar-reconciliation.ts";
import {
  digest,
  sealReceipt,
  type PolarContent,
} from "../../../../packages/oracles/src/polar-reconcile-receipt.ts";
import { applyPolarEvent, replayFencedPolarEvent } from "../src/subscriptions/polar-apply.ts";

const user = "fixture-owner";
const org = "fixture-org";
const customer = "fixture-customer";

const baseline: PolarContent = {
  version: 1,
  environment: "sandbox",
  organizationId: org,
  authIdsSha256: digest(JSON.stringify([user])),
  catalog: [
    { productId: "A", tier: "full" },
    { productId: "B", tier: "full" },
    { productId: "C", tier: "lite" },
    { productId: "D", tier: "lite" },
    { productId: "E", tier: "full" },
  ],
  accounts: [{ externalId: user, customerId: customer, tier: "full" }],
  subscriptions: [
    {
      id: "grandfathered",
      customerId: customer,
      externalId: user,
      productId: "E",
      status: "active",
      active: true,
    },
    {
      id: "historical",
      customerId: "retired",
      externalId: null,
      productId: "A",
      status: "canceled",
      active: false,
    },
  ],
  unboundCustomers: [{ customerId: "retired", deletedAt: "2026-10-31T04:03:24.123Z" }],
  outstandingCheckouts: 0,
};

const at = (seconds: string) => "2026-11-30T01:00:" + seconds + "Z";

const capture = (env: PolarContent["environment"], mode: "fenced" | "observation" = "fenced") =>
  JSON.stringify(
    sealReceipt(
      mode,
      at("01.000"),
      at("02.000"),
      { ...baseline, environment: env },
      mode === "fenced" ? digest("backup") : null,
    ),
  );

const scope = { organizationId: org, customerId: customer, externalId: user };

const state = (id: string, second: string, productIds: readonly string[]): PolarEvent => ({
  ...scope,
  type: "customer.state_changed",
  deliveryId: id,
  digest: digest(id),
  occurredAt: at(second),
  productIds,
});

const creation = (
  id: string,
  subscriptionId: string,
  checkoutId: string | null = "origin-checkout",
): PolarEvent => ({
  ...scope,
  type: "subscription.created",
  deliveryId: id,
  digest: digest(id),
  occurredAt: at("04.000"),
  subscriptionId,
  checkoutId,
  productId: "E",
});

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO auth."user"(id,name,email,discord_id,discord_app_installed) VALUES(${user},'Fixture','fixture@example.invalid','123',true)`;
  yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,discord_alerts_enabled,updated_at)
   VALUES('search',${user},'Fixture','ford','{}',true,true,'2020-01-01Z')`;
  yield* sql`INSERT INTO alerts.legacy_ingestion_run VALUES('run','{"id":"run"}')`;
  yield* sql`INSERT INTO alerts.search_notification_intent(id,run_id,publication_sequence,saved_search_id,user_id,channel,search_match_version,channel_config_version,payload)
   VALUES ('new','run',1,'search',${user},'discord',1,1,'{}'),('sent','run',2,'search',${user},'email',1,1,'{}')`;
  yield* sql`UPDATE alerts.search_notification_intent SET delivered_at=now() WHERE id='sent'`;
  yield* sql`INSERT INTO billing.billing_operation VALUES (${user},'checkout_open',null,now())`;
  assert(
    Result.isFailure(yield* Effect.result(importPolarReceipt(capture("sandbox", "observation")))),
  );
  assert(Result.isFailure(yield* Effect.result(importPolarReceipt(capture("production")))));
  const sample = capture("sandbox");
  assert.equal((yield* importPolarReceipt(sample)).subscriptions, 2);
  assert.equal((yield* importPolarReceipt(sample)).accounts, 1);
  assert.equal(yield* applyPolarEvent(creation("old", "grandfathered")), "repeated");
  const downgrade = state("downgrade", "05.123456", ["C"]);

  const retries = yield* Effect.forEach(
    Array.from({ length: 10 }),
    () => applyPolarEvent(downgrade),
    { concurrency: 10 },
  );

  assert.equal(retries.filter((value) => value === "applied").length, 1);
  assert.equal(retries.filter((value) => value === "duplicate").length, 9);
  assert.equal(yield* applyPolarEvent(state("same", "05.123456", ["C"])), "repeated");
  assert.equal(yield* applyPolarEvent(state("older", "05.123455", ["E"])), "stale");
  assert.equal(yield* applyPolarEvent(state("history", "00.000", ["A"])), "stale");

  for (const unsafe of [
    state("downgrade", "07.000", ["C"]),
    state("unknown", "07.000", ["alien"]),
    state("equal", "05.123456", ["A"]),
    state("race", "01.500", []),
    { ...downgrade, deliveryId: "bad-org", organizationId: "other" },
    { ...downgrade, deliveryId: "bad-user", externalId: "other" },
    { ...downgrade, deliveryId: "bad-customer", customerId: "other" },
  ]) {
    const event =
      unsafe.deliveryId === "downgrade" ? { ...unsafe, digest: digest("different") } : unsafe;

    assert(Result.isFailure(yield* Effect.result(applyPolarEvent(event))));
  }

  assert.equal(yield* applyPolarEvent(state("upgrade", "06.000", ["D", "E"])), "applied");
  assert(Result.isFailure(yield* Effect.result(applyPolarEvent(state("missed", "05.500", [])))));
  assert(Result.isFailure(yield* Effect.result(importPolarReceipt(sample))));
  assert.deepEqual(
    yield* sql`SELECT email_alerts_enabled,discord_alerts_enabled,email_config_version FROM alerts.saved_search`,
    [{ email_alerts_enabled: true, discord_alerts_enabled: true, email_config_version: 1 }],
  );
  assert.deepEqual(yield* sql`SELECT state FROM billing.billing_operation`, [
    { state: "checkout_open" },
  ]);
  assert.deepEqual(yield* sql`SELECT count(*)::int AS n FROM billing.polar_effect`, [{ n: 3 }]);

  // Separate, disposable production-mode rehearsal. The real signer and service are never consulted.
  yield* verifyCandidateCanonical;
  yield* sql`TRUNCATE billing.polar_generation,billing.polar_customer,billing.polar_subscription,billing.polar_product,billing.polar_effect,billing.polar_settlement,billing.polar_delivery,billing.polar_unbound_customer`;
  yield* sql`CREATE SCHEMA auth_transfer`;
  yield* sql`CREATE TABLE auth_transfer.baseline(singleton boolean PRIMARY KEY,generation text NOT NULL)`;
  yield* sql`CREATE TABLE auth_transfer.event(ordinal bigint PRIMARY KEY)`;
  yield* sql`INSERT INTO auth_transfer.baseline VALUES(true,'auth-fixture')`;
  yield* sql`INSERT INTO billing.operation_generation VALUES(true,'ops','auth-fixture',${digest("backup")})`;
  yield* sql`INSERT INTO alerts.transfer_generation VALUES(true,'alerts','auth-fixture','digest',0,0,0,0)`;
  const liveFixture = capture("production");
  yield* sql`UPDATE billing.operation_generation SET source_backup_sha256=${digest("another sealed backup")}`;
  assert(Result.isFailure(yield* Effect.result(importPolarReceipt(liveFixture))));
  yield* sql`UPDATE billing.operation_generation SET source_backup_sha256=${digest("backup")}`;
  assert.equal((yield* importPolarReceipt(liveFixture)).products, 5);
  yield* verifyLegacyReceipt({
    ...scope,
    type: "customer.state_changed",
    deliveryId: "legacy-old",
    digest: digest("legacy-old"),
    occurredAt: at("00.123456"),
    productIds: ["C"],
  });
  assert(Result.isFailure(yield* Effect.result(applyPolarEvent(downgrade))));
  assert(
    Result.isFailure(
      yield* Effect.result(replayFencedPolarEvent(state("pre-fence", "00.000", []))),
    ),
  );
  assert(
    Result.isFailure(
      yield* Effect.result(replayFencedPolarEvent(creation("unbound-checkout", "sub-new"))),
    ),
  );
  yield* sql`INSERT INTO billing.checkout_origin VALUES(${user},'origin-checkout')`;
  assert(
    Result.isFailure(
      yield* Effect.result(replayFencedPolarEvent(creation("wrong", "sub-new", "other"))),
    ),
  );
  assert.equal(yield* replayFencedPolarEvent(creation("create", "sub-new")), "applied");
  assert.equal(yield* replayFencedPolarEvent(creation("create-again", "sub-new")), "repeated");
  yield* sql`UPDATE alerts.search_notification_intent SET status='sending' WHERE id='new'`;
  assert(Result.isFailure(yield* Effect.result(replayFencedPolarEvent(downgrade))));
  yield* sql`UPDATE alerts.search_notification_intent SET status='pending' WHERE id='new'`;
  assert.equal(yield* replayFencedPolarEvent(downgrade), "applied");
  assert.equal(yield* replayFencedPolarEvent(downgrade), "duplicate");
  assert.deepEqual(yield* sql`SELECT state FROM billing.billing_operation`, [
    { state: "checkout_completed" },
  ]);
  assert.deepEqual(
    yield* sql`SELECT email_alerts_enabled,discord_alerts_enabled,email_config_version,discord_config_version,updated_at > '2020-01-01Z' AS updated FROM alerts.saved_search`,
    [
      {
        email_alerts_enabled: false,
        discord_alerts_enabled: false,
        email_config_version: 2,
        discord_config_version: 2,
        updated: true,
      },
    ],
  );
  assert.deepEqual(
    yield* sql`SELECT id,cancelled_at IS NOT NULL AS cancelled FROM alerts.search_notification_intent ORDER BY id`,
    [
      { id: "new", cancelled: true },
      { id: "sent", cancelled: false },
    ],
  );
  assert.deepEqual(yield* sql`SELECT discord_app_installed,discord_id FROM auth."user"`, [
    { discord_app_installed: true, discord_id: "123" },
  ]);
  assert.deepEqual(yield* sql`SELECT count(*)::int AS n FROM billing.operation_event`, [{ n: 1 }]);
  assert.deepEqual(yield* sql`SELECT count(*)::int AS n FROM alerts.transfer_event`, [{ n: 4 }]);
  assert.deepEqual(yield* sql`SELECT count(*)::int AS n FROM billing.polar_effect`, [{ n: 5 }]);
  yield* Effect.logInfo(
    "Verified 10 concurrent deliveries, both capture scopes, eight rejected conflicts, once-only database effects and rollback journals.",
  );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const socket = yield* Config.String("TEST_PG_SOCKET").pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/)),
        ),
      ),
    );

    yield* verify.pipe(
      Effect.provide(
        PgClient.layer({
          path: socket + "/.s.PGSQL.5432",
          database: "postgres",
          maxConnections: 12,
          prepare: false,
        }),
      ),
    );
  }),
);
