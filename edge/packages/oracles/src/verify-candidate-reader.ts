import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Effect, Redacted, Result } from "effect";
import { SqlClient } from "effect/sql";
import { attestCandidateReader } from "./candidate-reader.ts";

const fixture = process.env.TEST_CANDIDATE_PG;

if (!fixture || !/^postgresql:\/\/postgres@127\.0\.0\.1:[0-9]+\/postgres$/u.test(fixture))
  throw Error("Use the disposable candidate Postgres fixture.");

const reader = PgClient.layer({
  url: Redacted.make(fixture.replace("postgres@", "jyi_buyer_witness_dec01@")),
  maxConnections: 1,
  prepare: false,
});

const owner = PgClient.layer({ url: Redacted.make(fixture), maxConnections: 1, prepare: false });

await Effect.runPromise(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const attest = attestCandidateReader.pipe(Effect.provide(reader));
    const ambient = yield* attest;

    const grants = [
      [
        sql`GRANT SELECT (id) ON account.private_test TO PUBLIC`,
        sql`REVOKE SELECT (id) ON account.private_test FROM PUBLIC`,
      ],
      [
        sql`GRANT UPDATE (vin) ON search.vehicle TO jyi_buyer_witness_dec01`,
        sql`REVOKE UPDATE (vin) ON search.vehicle FROM jyi_buyer_witness_dec01`,
      ],
      [
        sql`GRANT CREATE ON SCHEMA public TO PUBLIC`,
        sql`REVOKE CREATE ON SCHEMA public FROM PUBLIC`,
      ],
      [
        sql`GRANT pg_read_all_data TO jyi_buyer_witness_dec01`,
        sql`REVOKE pg_read_all_data FROM jyi_buyer_witness_dec01`,
      ],
      [
        sql`CREATE FUNCTION public.candidate_fixture_definer() RETURNS integer SECURITY DEFINER LANGUAGE SQL AS 'SELECT 1'`,
        sql`DROP FUNCTION public.candidate_fixture_definer()`,
      ],
    ] as const;

    for (const [grant, revoke] of grants) {
      yield* grant;
      const outcome = yield* Effect.result(attest);
      yield* revoke;
      assert.ok(Result.isFailure(outcome));
      yield* attest;
    }

    console.log(
      JSON.stringify({ fixtureReader: ambient, contaminatingGrantsRejected: grants.length }),
    );
  }).pipe(Effect.provide(owner)),
);
