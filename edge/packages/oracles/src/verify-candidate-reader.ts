import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Effect, Redacted, Result } from "effect";
import { SqlClient } from "effect/sql";
import { attestCandidateReader } from "./candidate-reader.ts";
import { CaptureFailed } from "./private-capture.ts";
import { observationPeriod } from "./search-observation-period.ts";

const fixture = process.env.TEST_CANDIDATE_PG;

if (!fixture || !/^postgresql:\/\/postgres@127\.0\.0\.1:[0-9]+\/postgres$/u.test(fixture))
  throw Error("Use the disposable candidate Postgres fixture.");

const reader = PgClient.layer({
  url: Redacted.make(fixture.replace("postgres@", observationPeriod.readerRole + "@")),
  maxConnections: 1,
  prepare: false,
});

const owner = PgClient.layer({ url: Redacted.make(fixture), maxConnections: 1, prepare: false });

const otherRole =
  observationPeriod.label === "dec01" ? "jyi_buyer_witness_dec03" : "jyi_buyer_witness_dec01";

const wrongReader = PgClient.layer({
  url: Redacted.make(fixture.replace("postgres@", otherRole + "@")),
  maxConnections: 1,
  prepare: false,
});

await Effect.runPromise(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    assert.deepEqual(
      yield* sql`SELECT rolvaliduntil=${new Date(observationPeriod.expires).toISOString()}::timestamptz AS expires
        FROM pg_roles WHERE rolname=${observationPeriod.readerRole}`,
      [{ expires: true }],
    );
    const attest = attestCandidateReader.pipe(Effect.provide(reader));
    const ambient = yield* attest;

    const wrongWindow = yield* Effect.result(
      attestCandidateReader.pipe(Effect.provide(wrongReader)),
    );

    assert.ok(Result.isFailure(wrongWindow) && wrongWindow.failure instanceof CaptureFailed);
    const role = sql(observationPeriod.readerRole);

    const grants = [
      [
        sql`GRANT SELECT (id) ON account.private_test TO PUBLIC`,
        sql`REVOKE SELECT (id) ON account.private_test FROM PUBLIC`,
      ],
      [
        sql`GRANT UPDATE (vin) ON search.vehicle TO ${role}`,
        sql`REVOKE UPDATE (vin) ON search.vehicle FROM ${role}`,
      ],
      [
        sql`GRANT CREATE ON SCHEMA public TO PUBLIC`,
        sql`REVOKE CREATE ON SCHEMA public FROM PUBLIC`,
      ],
      [sql`GRANT pg_read_all_data TO ${role}`, sql`REVOKE pg_read_all_data FROM ${role}`],
      [
        sql`CREATE FUNCTION public.candidate_fixture_definer() RETURNS integer SECURITY DEFINER LANGUAGE SQL AS 'SELECT 1'`,
        sql`DROP FUNCTION public.candidate_fixture_definer()`,
      ],
    ] as const;

    for (const [grant, revoke] of grants) {
      yield* grant;
      const outcome = yield* Effect.result(attest);
      yield* revoke;
      assert.ok(Result.isFailure(outcome) && outcome.failure instanceof CaptureFailed);
      yield* attest;
    }

    yield* sql`ALTER ROLE ${role} VALID UNTIL 'infinity'`;
    const extended = yield* Effect.result(attest);
    yield* observationPeriod.label === "dec01"
      ? sql`ALTER ROLE ${role} VALID UNTIL '2026-12-06T00:00:00Z'`
      : sql`ALTER ROLE ${role} VALID UNTIL '2026-12-08T00:00:00Z'`;
    assert.ok(Result.isFailure(extended) && extended.failure instanceof CaptureFailed);
    yield* attest;

    console.log(
      JSON.stringify({
        window: observationPeriod.label,
        fixtureReader: ambient,
        otherWindowRejected: true,
        extendedExpiryRejected: true,
        contaminatingGrantsRejected: grants.length,
      }),
    );
  }).pipe(Effect.provide(owner)),
);
