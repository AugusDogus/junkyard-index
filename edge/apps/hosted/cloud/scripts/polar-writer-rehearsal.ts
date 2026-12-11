import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Config, Deferred, Effect, Fiber, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { replayFencedPolarEvent } from "../src/subscriptions/polar-apply.ts";
import type { PolarEvent } from "../src/subscriptions/polar-event.ts";
import { requireCandidateWriter } from "../src/subscriptions/polar-writer.ts";
import { transitionWriter } from "./polar-writer-transition.ts";
import { verifyLegacyGrant } from "./verify-polar-legacy-grant.ts";
import type { LegacyReceipt } from "./polar-writer-scope.ts";

const org = "fixture-org";
const candidate = "c".repeat(64);

const source: LegacyReceipt = {
  stack: "legacy",
  environment: "production",
  organizationId: org,
  generation: "a".repeat(64),
  readEnd: "2026-11-30T01:00:00.123456Z",
  mode: "fenced",
  grantId: null,
  unsettledEffects: 0,
  ledgerSha256: "b".repeat(64),
};

const open = (rev: string, data: LegacyReceipt) =>
  transitionWriter(rev, { action: "candidate", source: Effect.succeed(data) });

const close = (rev: string) =>
  transitionWriter(rev, {
    action: "close",
    environment: "production",
    organizationId: org,
    candidateGeneration: candidate,
  });

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const pins = {
    environment: source.environment,
    organizationId: org,
    generation: source.generation,
    readEnd: source.readEnd,
    digest: source.ledgerSha256,
    previous: null,
    grant: crypto.randomUUID(),
  };

  const reserve = (rev: string) =>
    transitionWriter(rev, { action: "reserve", source: Effect.succeed(source), pins });

  assert(Result.isFailure(yield* Effect.result(open("0", source))));
  assert.equal((yield* reserve("0")).mode, "legacy");
  assert.equal((yield* reserve("0")).revision, "1");
  assert.equal((yield* verifyLegacyGrant(pins)).source, "bootstrap");
  assert(Result.isFailure(yield* Effect.result(open("1", source))));
  assert(
    Result.isFailure(yield* Effect.result(verifyLegacyGrant({ ...pins, digest: "d".repeat(64) }))),
  );
  const fenced = { ...source, grantId: pins.grant, ledgerSha256: "e".repeat(64) };
  yield* sql`INSERT INTO billing.polar_generation VALUES(true,'production',${org},${candidate},now(),now())`;
  yield* sql`INSERT INTO billing.polar_admission_base VALUES(true,${source.generation},'production',${org},${candidate},repeat('f',64),'auth','billing',${fenced.ledgerSha256})`;
  yield* sql`INSERT INTO billing.polar_legacy_record VALUES('polar_admission_generation','1',${JSON.stringify(
    {
      generation: fenced.generation,
      environment: fenced.environment,
      organization_id: org,
      read_end: fenced.readEnd,
      mode: "fenced",
      grant_id: pins.grant,
    },
  )}::jsonb)`;

  for (const mismatch of [
    { ...fenced, mode: "active" as const },
    { ...fenced, unsettledEffects: 1 },
    { ...fenced, ledgerSha256: source.ledgerSha256 },
    { ...fenced, environment: "sandbox" as const },
    { ...fenced, organizationId: "other" },
    { ...fenced, generation: "d".repeat(64) },
    { ...fenced, readEnd: "2026-11-30T01:00:00.123457Z" },
    { ...fenced, grantId: crypto.randomUUID() },
  ])
    assert(Result.isFailure(yield* Effect.result(open("1", mismatch))));
  assert.equal((yield* open("1", fenced)).revision, "2");
  assert(Result.isFailure(yield* Effect.result(verifyLegacyGrant(pins))));
  assert(Result.isFailure(yield* Effect.result(close("1"))));
  assert(
    Result.isFailure(yield* Effect.result(sql.withTransaction(requireCandidateWriter("other")))),
  );

  // Replay a settled legacy event with a fresh delivery ID through the billing entry point.
  const alias: PolarEvent = {
    type: "customer.state_changed",
    deliveryId: "during-close",
    digest: "a".repeat(64),
    customerId: "fixture-customer",
    externalId: "fixture-user",
    organizationId: org,
    occurredAt: source.readEnd,
    productIds: [],
  };

  yield* sql`CREATE SCHEMA auth_transfer`;
  yield* sql`CREATE TABLE auth_transfer.baseline(singleton boolean PRIMARY KEY,generation text NOT NULL)`;
  yield* sql`INSERT INTO auth_transfer.baseline VALUES(true,'auth')`;
  yield* sql`INSERT INTO billing.operation_generation VALUES(true,'billing','auth',repeat('f',64))`;
  yield* sql`INSERT INTO alerts.transfer_generation VALUES(true,'alerts','auth','fixture',0,0,0,0)`;
  yield* sql`INSERT INTO billing.polar_legacy_record VALUES('polar_admission_delivery','legacy-original',${JSON.stringify(
    {
      digest: "d".repeat(64),
      canonical_delivery_id: "legacy-original",
      tier: "free",
      outcome: "stale",
      business_key: JSON.stringify([alias.type, alias.customerId, alias.occurredAt]),
      event: JSON.stringify({ ...alias, deliveryId: "legacy-original", digest: "d".repeat(64) }),
    },
  )}::jsonb)`;
  const entered = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();

  const write = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        assert.equal(yield* replayFencedPolarEvent(alias), "repeated");
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(release);
      }),
    )
    .pipe(Effect.forkChild);

  yield* Deferred.await(entered).pipe(Effect.timeout("5 seconds"));
  const closing = yield* close("2").pipe(Effect.forkChild);

  const waitForLock = Effect.gen(function* () {
    const rows = yield* sql`SELECT 1 FROM pg_stat_activity WHERE pid <> pg_backend_pid()
      AND cardinality(pg_blocking_pids(pid))>0 AND query LIKE '%FROM billing.polar_writer WHERE singleton FOR UPDATE%'`;

    return rows.length === 1;
  });

  let blocked = false;

  for (let i = 0; i < 100 && !blocked; i++) {
    blocked = yield* waitForLock;

    if (!blocked) yield* Effect.sleep("10 millis");
  }

  yield* Deferred.succeed(release, undefined);
  yield* Fiber.join(write);
  assert.equal((yield* Fiber.join(closing)).revision, "3");
  assert.equal(blocked, true);
  assert.equal(
    (yield* sql`SELECT 1 FROM billing.polar_delivery WHERE delivery_id='during-close' AND outcome='repeated'`)
      .length,
    1,
  );
  assert(Result.isFailure(yield* Effect.result(replayFencedPolarEvent(alias))));
  const rollback = { ...fenced, generation: "9".repeat(64), ledgerSha256: "8".repeat(64) };

  const next = {
    ...pins,
    previous: pins.grant,
    grant: crypto.randomUUID(),
    generation: rollback.generation,
    digest: rollback.ledgerSha256,
  };

  const restore = (grant: string) =>
    transitionWriter("3", {
      action: "reserve",
      pins: { ...next, grant },
      source: Effect.succeed(rollback),
    });

  assert(Result.isFailure(yield* Effect.result(restore(next.grant))));
  yield* sql`INSERT INTO billing.polar_rollback_release VALUES(3,'production',${org},${next.generation},${next.readEnd},${next.digest},${pins.grant})`;
  assert(Result.isFailure(yield* Effect.result(restore(pins.grant))));
  assert.equal((yield* restore(next.grant)).revision, "4");
  assert.equal((yield* verifyLegacyGrant(next)).source, "rollback-release");
  yield* sql`UPDATE billing.polar_rollback_release SET read_end='wrong' WHERE writer_revision=3`;
  assert(Result.isFailure(yield* Effect.result(verifyLegacyGrant(next))));
  assert(Result.isFailure(yield* Effect.result(verifyLegacyGrant(pins))));
  assert.equal((yield* sql`SELECT 1 FROM billing.polar_legacy_grant`).length, 2);
});

const socket = await Effect.runPromise(
  Config.String("TEST_PG_SOCKET").pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/u)),
      ),
    ),
  ),
);

await Effect.runPromise(
  verify.pipe(
    Effect.provide(
      PgClient.layer({
        path: socket + "/.s.PGSQL.5432",
        database: "postgres",
        prepare: false,
        maxConnections: 6,
      }),
    ),
  ),
);

console.log(
  JSON.stringify({
    rejectedSourceMismatches: 8,
    durableGrants: 2,
    drainedCandidateTransactions: 1,
  }),
);
