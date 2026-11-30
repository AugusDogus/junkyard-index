import assert from "node:assert/strict";
import { join } from "node:path";
import { stat } from "node:fs/promises";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Redacted, Schema } from "effect";
import { accountSession } from "../src/account/session.ts";

const mode = Schema.decodeUnknownSync(Schema.Literals(["present", "revoked"]))(process.argv[2]);
const directory = Schema.decodeUnknownSync(Schema.NonEmptyString)(process.env.TEST_PG_SOCKET);

assert.ok((await stat(join(directory, ".s.PGSQL.5432"))).isSocket());

const fixture = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      cookie: Schema.String,
      secret: Schema.String,
    }),
  ),
)(await Bun.file(join(directory, "synthetic-session.json")).text());

await Effect.runPromise(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const id = yield* accountSession(fixture.cookie, Redacted.make(fixture.secret)).pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );

    assert.equal(id, mode === "present" ? fixture.id : null);
  }),
);

console.log("Postgres session fixture " + mode + ".");
