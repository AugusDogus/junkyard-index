import { requireUnarmedBilling } from "../billing-transfer/fence.ts";
import { openSqlite, type AuthSqlite } from "./sqlite.ts";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { applyEvent } from "./apply-event.ts";
import { history, type AuthEvent } from "./history.ts";
import { lockAuthTables, readPostgres } from "./postgres.ts";
import {
  failed,
  generation,
  readSqlite,
  receipts,
  safely,
  tables,
  type Snapshot,
} from "./snapshot.ts";

// SQLite stores the reviewed legacy roster trigger without IF NOT EXISTS.
const polarSignupTrigger = [
  "CREATE TRIGGER polar_admission_signup AFTER INSERT ON user",
  "WHEN EXISTS ( SELECT 1 FROM polar_admission_generation",
  "WHERE singleton = 1 AND mode = 'active' AND grant_id IS NOT NULL )",
  "BEGIN INSERT INTO polar_admission_customer (user_id, customer_id, tier)",
  "VALUES (NEW.id, NULL, 'free'); END",
].join(" ");

const AuthTrigger = Schema.Struct({
  name: Schema.String,
  tbl_name: Schema.String,
  sql: Schema.NullOr(Schema.String),
});

export function replayAuthImage(
  db: AuthSqlite,
  baseline: string,
  events: readonly AuthEvent[],
  expected: string,
  scope: "auth-only" | "fenced-polar" = "auth-only",
) {
  const triggers = Schema.decodeUnknownSync(Schema.Array(AuthTrigger))(
    db
      .prepare(
        "SELECT name,tbl_name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('user','account','session','verification')",
      )
      .all(),
  );

  if (
    triggers.some(
      (trigger) =>
        scope !== "fenced-polar" ||
        trigger.name !== "polar_admission_signup" ||
        trigger.tbl_name !== "user" ||
        trigger.sql?.replace(/\s+/gu, " ") !== polarSignupTrigger,
    )
  )
    throw failed(
      "An unreviewed SQLite trigger can modify records during replay. Inspect it before transferring writer ownership.",
    );
  db.exec(`CREATE TABLE IF NOT EXISTS jyi_auth_replay (
    generation TEXT NOT NULL, txn TEXT NOT NULL, ordinal INTEGER NOT NULL UNIQUE,
    readback TEXT NOT NULL, PRIMARY KEY(generation,txn))`);

  const [head] = Schema.decodeUnknownSync(
    Schema.Array(
      Schema.Struct({ generation: Schema.String, ordinal: Schema.Int, readback: Schema.String }),
    ),
  )(
    db
      .prepare(
        "SELECT generation,ordinal,readback FROM jyi_auth_replay ORDER BY ordinal DESC LIMIT 1",
      )
      .all(),
  );

  const from = head?.ordinal ?? 0;

  if (
    (head && head.generation !== baseline) ||
    from > (events.at(-1)?.ordinal ?? 0) ||
    generation(readSqlite(db)) !== (head?.readback ?? baseline)
  )
    throw failed(
      "Legacy auth copy or replay watermark differs from the expected generation. Preserve it and reconcile before retrying.",
    );
  const pending = events.filter((event) => event.ordinal > from);
  const cascades = new Set<string>();

  for (const [i, event] of pending.entries()) {
    applyEvent(db, event, cascades);

    if (pending[i + 1]?.txn === event.txn) continue;

    if (cascades.size > 0)
      throw failed("A cascading auth deletion lacks its journal event. Keep both writers fenced.");
    // All markers publish with this batch only after its final SQLite readback matches.
    db.prepare(
      "INSERT INTO jyi_auth_replay (generation,txn,ordinal,readback) VALUES (?,?,?,?)",
    ).run(baseline, event.txn, event.ordinal, expected);
  }

  const destination = readSqlite(db);
  const actual = generation(destination);

  if (
    actual !== expected ||
    tables.some((table) => db.prepare(`PRAGMA foreign_key_check("${table}")`).get())
  )
    throw failed(
      "Reverse replay readback or foreign keys differ. SQLite kept its prior state. Reconcile the fenced copies.",
    );

  return {
    generation: baseline,
    readback: actual,
    tables: receipts(destination),
    applied: pending.length,
    watermark: events.at(-1)?.ordinal ?? 0,
  };
}

export const replayAuth = Effect.fnUntraced(function* (baseline: Snapshot, target: string) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* lockAuthTables("SHARE");
      yield* requireUnarmedBilling;

      const [base] = yield* sql<{
        generation: string;
      }>`SELECT generation FROM auth_transfer.baseline WHERE singleton`;

      const source = generation(baseline);

      if (base?.generation !== source)
        return yield* failed("Selected archive does not match the armed auth generation.");
      using encoder = openSqlite(":memory:");
      const expected = generation(yield* readPostgres(encoder.db));
      const events = yield* history(encoder.db);

      return yield* safely(() => {
        using targetDb = openSqlite({ path: target, mode: "rw" });
        const db = targetDb.db;
        db.exec("PRAGMA foreign_keys=ON");

        return db.transaction(() => replayAuthImage(db, source, events, expected)).immediate();
      }, "SQLite rollback verification failed. Its prior rows and replay markers were preserved.");
    }),
  );
});
