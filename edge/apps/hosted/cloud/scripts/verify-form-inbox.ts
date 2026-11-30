import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { receiveContact, receiveYard } from "../src/forms/inbox.ts";
import { Contact, YardRequest } from "../src/forms/input.ts";
import { createAuth } from "../src/migrations/auth.ts";
import { createFormInbox } from "../src/migrations/form-inbox.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const socket = yield* Config.String("TEST_PG_SOCKET");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createAuth;
      yield* createFormInbox;

      const contact = yield* Schema.decodeUnknownEffect(Contact)({
        name: "Buyer",
        email: "buyer@example.invalid",
        message: "This is a fixture message.",
      });

      yield* receiveContact(contact);
      assert.deepEqual(yield* sql`SELECT name,email,message FROM form_test_inbox.contact`, [
        contact,
      ]);

      const yard = yield* Schema.decodeUnknownEffect(YardRequest)({
        yardName: " Fixture Yard ",
        website: "owner:unused@yard.example",
        requesterEmail: " buyer@example.invalid ",
        clientDistinctId: "fixture-visitor",
      });

      yield* sql`INSERT INTO auth."user" (id,name,email) VALUES ('fixture','Fixture','fixture@example.invalid')`;

      const admitted = yield* Effect.forEach(
        Array.from({ length: 12 }),
        () => receiveYard(yard, "fixture", "fixture-rate-key"),
        { concurrency: 12 },
      );

      assert.equal(admitted.filter((id) => id !== null).length, 3);

      const rows =
        yield* sql`SELECT yard_name,website,requester_email,user_id,client_distinct_id FROM form_test_inbox.yard_request`;

      assert.equal(rows.length, 3);

      for (const row of rows)
        assert.deepEqual(row, {
          yard_name: "Fixture Yard",
          website: "https://yard.example/",
          requester_email: contact.email,
          user_id: "fixture",
          client_distinct_id: "fixture-visitor",
        });
      yield* sql`UPDATE form_test_inbox.yard_request SET received_at=now()-interval '61 minutes'`;
      assert.ok(yield* receiveYard({ yardName: "Another Yard" }, null, "fixture-rate-key"));
      assert.ok(yield* receiveYard({ yardName: "Another Yard" }, null, "another-fixture"));
    }).pipe(
      Effect.provide(
        PgClient.layer({ host: socket, database: "postgres", maxConnections: 12, prepare: false }),
      ),
    );
  }),
);
