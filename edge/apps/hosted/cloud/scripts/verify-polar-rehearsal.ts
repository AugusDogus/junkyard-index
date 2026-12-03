import assert from "node:assert/strict";
import { basename } from "node:path";
import { PgClient } from "@effect/sql-pg";
import { Config, ConfigProvider, Effect, Option, Redacted, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { SqlClient } from "effect/sql";
import { Webhook } from "standardwebhooks";
import { replayFencedPolarEvent } from "../src/subscriptions/polar-apply.ts";
import { verifyPolarDelivery } from "../src/subscriptions/polar-delivery.ts";
import {
  polarRehearsalPath,
  polarRehearsalSignerName,
  receivePolarRehearsal,
} from "../src/subscriptions/polar-rehearsal-route.ts";

const FixtureDelivery = Schema.Struct({
  deliveryId: Schema.NonEmptyString,
  payload: Schema.Unknown,
});

const Fixture = Schema.Struct({
  events: Schema.Array(FixtureDelivery).check(Schema.isMinLength(2), Schema.isMaxLength(12)),
});

const tag = "polar-rehearsal-only-signing-key-123";

const secrets = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ [polarRehearsalSignerName]: tag }),
);

const unavailable = ConfigProvider.layer(ConfigProvider.fromUnknown({}));
const webhook = new Webhook(Buffer.from(tag).toString("base64"));
const wallet = "fixture-customer";
const user = "fixture-user";
const organization = "fixture-org";
const past = "2026-11-11T12:00:00.123456Z";

const examples = [
  {
    deliveryId: "customer-original",
    payload: {
      type: "customer.state_changed",
      timestamp: past,
      data: {
        id: wallet,
        external_id: user,
        organization_id: organization,
        active_subscriptions: [],
      },
    },
  },
  {
    deliveryId: "subscription-original",
    payload: {
      type: "subscription.created",
      timestamp: "2026-11-11T12:20:00.123456Z",
      data: {
        id: "fixture-subscription",
        product_id: "liteMonthly",
        customer_id: wallet,
        checkout_id: "fixture-checkout",
        customer: { id: wallet, external_id: user, organization_id: organization },
        product: { id: "liteMonthly", organization_id: organization },
      },
    },
  },
];

const signed = (id: string, text: string) => {
  const now = new Date();

  return new Request("https://rehearsal.invalid" + polarRehearsalPath, {
    method: "POST",
    body: text,
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(Math.floor(now.getTime() / 1_000)),
      "webhook-signature": webhook.sign(id, now, text),
    },
  });
};

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const caseFile = yield* Config.option(Config.String("POLAR_REHEARSAL_EVENTS"));

  const fixtures = Option.isSome(caseFile)
    ? (yield* Schema.decodeUnknownEffect(Fixture)(
        yield* Effect.promise(() => Bun.file(caseFile.value).json()),
      )).events
    : examples;

  const receive = (r: Request, enabled = true) =>
    receivePolarRehearsal(replayFencedPolarEvent).pipe(
      Effect.provide(enabled ? secrets : unavailable),
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(r)),
      Effect.map((response) => response.status),
    );

  assert.equal(yield* receive(signed("disabled", "{}"), false), 404);
  assert.equal(
    yield* receive(
      new Request("https://rehearsal.invalid" + polarRehearsalPath, {
        method: "POST",
        body: "{}",
      }),
    ),
    400,
  );

  const events = yield* Effect.forEach(fixtures, (fixture) =>
    Effect.gen(function* () {
      const body = JSON.stringify(fixture.payload);
      const request = signed(fixture.deliveryId, body);

      const parsed = yield* verifyPolarDelivery(
        yield* Effect.promise(() => request.arrayBuffer()),
        Object.fromEntries(request.headers),
        Redacted.make(tag),
      );

      assert(parsed);

      return { event: parsed, body };
    }),
  );

  const ordered = events.toSorted((a, b) => a.event.occurredAt.localeCompare(b.event.occurredAt));
  const [first] = ordered;

  assert(first);
  const { organizationId } = first.event;
  const readEnd = new Date(Date.parse(first.event.occurredAt) - 1_000).toISOString();
  const customerIds = new Map<string, string>();

  for (const { event } of ordered) {
    assert.equal(event.organizationId, organizationId);
    const known = customerIds.get(event.externalId);

    if (known !== undefined) assert.equal(known, event.customerId);
    customerIds.set(event.externalId, event.customerId);
  }

  yield* sql`CREATE SCHEMA auth_transfer`;
  yield* sql`CREATE TABLE auth_transfer.baseline (singleton boolean PRIMARY KEY CHECK(singleton), generation text NOT NULL UNIQUE)`;
  yield* sql`INSERT INTO auth_transfer.baseline VALUES(true,'auth-fixture')`;
  yield* sql`INSERT INTO alerts.transfer_generation VALUES(true,'alerts-fixture','auth-fixture','dependencies',0,0,0,0)`;
  yield* sql`INSERT INTO billing.operation_generation VALUES(true,'billing-fixture','auth-fixture',repeat('a',64))`;
  yield* sql`INSERT INTO billing.polar_generation VALUES(true,'production',${organizationId},repeat('b',64),${readEnd}::timestamptz,${readEnd}::timestamptz)`;
  yield* sql`INSERT INTO billing.polar_admission_base VALUES(true,repeat('c',64),'production',${organizationId},
    repeat('b',64),repeat('a',64),'auth-fixture','billing-fixture',repeat('d',64))`;
  yield* sql`INSERT INTO billing.polar_legacy_record VALUES('polar_admission_generation','1',
    jsonb_build_object('generation',repeat('c',64),'environment','production','organization_id',${organizationId}::text,'mode','fenced'))`;
  yield* sql`INSERT INTO billing.polar_product VALUES('liteMonthly','lite'),('liteAnnual','lite'),('fullMonthly','full'),('fullAnnual','full'),('legacyFull','full')`;

  for (const [userId, customerId] of customerIds) {
    yield* sql`INSERT INTO auth."user"(id,name,email) VALUES(${userId},'Fixture',${userId + "@example.invalid"})`;
    yield* sql`INSERT INTO billing.polar_customer(user_id,customer_id,tier) VALUES(${userId},${customerId},'full')`;
  }

  for (const { event } of ordered) {
    if (event.type !== "subscription.created" || !event.checkoutId) continue;
    yield* sql`INSERT INTO billing.billing_operation VALUES(${event.externalId},'checkout_open',NULL,clock_timestamp()+interval '30 minutes')`;
    yield* sql`INSERT INTO billing.checkout_origin VALUES(${event.externalId},${event.checkoutId})`;
  }

  assert.equal(yield* receive(signed(first.event.deliveryId, first.body)), 409);
  assert.deepEqual(yield* sql`SELECT count(*)::int AS n FROM billing.polar_delivery`, [{ n: 0 }]);

  yield* sql`UPDATE billing.polar_writer SET revision=1,mode='candidate',environment='production',organization_id=${organizationId},
    candidate_generation=repeat('b',64),legacy_generation=repeat('c',64),read_end=${readEnd},snapshot_digest=repeat('d',64) WHERE singleton`;

  for (const { event, body } of ordered) {
    assert.equal(yield* receive(signed(event.deliveryId, body)), 204);
    const before = yield* sql`SELECT count(*)::int AS n FROM billing.polar_effect`;

    assert.equal(yield* receive(signed(event.deliveryId, body)), 204);
    assert.equal(yield* receive(signed(event.deliveryId + "-redelivery", body)), 204);
    assert.deepEqual(yield* sql`SELECT count(*)::int AS n FROM billing.polar_effect`, before);
  }

  const result = yield* sql`SELECT
    (SELECT count(*)::int FROM billing.polar_delivery WHERE outcome='applied') AS applied,
    (SELECT count(*)::int FROM billing.polar_delivery WHERE outcome='repeated') AS aliases,
    (SELECT count(*)::int FROM billing.polar_subscription) AS subscriptions,
    (SELECT count(*)::int FROM billing.billing_operation WHERE state='checkout_completed') AS completed,
    (SELECT count(*)::int FROM billing.polar_effect) AS intents`;

  const checkoutCount = ordered.filter(
    ({ event }) => event.type === "subscription.created" && event.checkoutId,
  ).length;

  assert.equal(result[0]?.completed, checkoutCount);
  yield* sql`UPDATE billing.polar_writer SET mode='fenced',revision=2 WHERE singleton`;
  assert.equal(yield* receive(signed(first.event.deliveryId, first.body)), 409);
  assert.deepEqual(
    yield* sql`SELECT count(*)::int AS n FROM billing.polar_delivery WHERE outcome='applied'`,
    [{ n: result[0]?.applied }],
  );
  console.log(
    JSON.stringify({
      source: Option.isSome(caseFile) ? "scrubbed-existing-polar" : "synthetic",
      deliveries: ordered.length,
      sameIdRetries: ordered.length,
      aliasRetries: ordered.length,
      ...result[0],
      externalDispatches: 0,
    }),
  );
});

const socket = await Effect.runPromise(Config.String("TEST_PG_SOCKET"));
const pgUser = await Effect.runPromise(Config.String("POLAR_REHEARSAL_USER"));

assert.match(basename(socket), /^jyi-postgres\.[a-zA-Z0-9]+$/);

const url = Redacted.make(
  "postgresql://" +
    encodeURIComponent(pgUser) +
    "@localhost/postgres?host=" +
    encodeURIComponent(socket),
);

await Effect.runPromise(
  verify.pipe(Effect.provide(PgClient.layer({ url, maxConnections: 4, prepare: false }))),
);
