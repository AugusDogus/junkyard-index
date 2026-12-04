import { expect, test } from "bun:test";
import { Effect, ManagedRuntime } from "effect";
import { SqlClient } from "effect/sql";
import { PgliteClient } from "@effect/sql-pglite";
import { addPackedSearchCards, packedCardV1Fields } from "./packed-card.ts";

test("existing, changed and irregular search cards retain their original object", async () => {
  const db = ManagedRuntime.make(PgliteClient.layer());

  try {
    await db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const card = Object.fromEntries(packedCardV1Fields.map((field) => [field, null]));

        yield* sql`CREATE SCHEMA search`;
        yield* sql`CREATE TABLE search.vehicle(card jsonb NOT NULL)`;
        yield* sql`INSERT INTO search.vehicle VALUES (${JSON.stringify(card)}::jsonb)`;
        yield* addPackedSearchCards;

        const stored = sql`SELECT packed_card_v1 AS packed FROM search.vehicle`;

        expect(yield* stored).toEqual([{ packed: null }]);
        yield* sql`UPDATE search.vehicle SET card = card || '{"year": 2026, "arrivalDate": {"kind":"unknown"}}'::jsonb`;

        const expected = packedCardV1Fields.map((key) => {
          if (key === "year") return 2026;

          if (key === "arrivalDate") return { kind: "unknown" };

          return null;
        });

        expect(yield* stored).toEqual([{ packed: expected }]);
        yield* sql`UPDATE search.vehicle SET card = card - 'trim'`;
        expect(yield* stored).toEqual([{ packed: null }]);
        yield* sql`UPDATE search.vehicle SET card = ${JSON.stringify({ ...card, extra: true })}::jsonb`;
        expect(yield* stored).toEqual([{ packed: null }]);
      }),
    );
  } finally {
    await db.dispose();
  }
}, 30_000);
