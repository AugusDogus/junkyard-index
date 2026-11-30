import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { applyEvent } from "./apply-event.ts";
import { history, type AuthEvent } from "./history.ts";
import { lockAuthTables, readPostgres } from "./postgres.ts";
import { failed, generation, readSqlite, receipts, safely, type Snapshot } from "./snapshot.ts";

function applyHistory(
  db: Database,
  baseline: string,
  events: readonly AuthEvent[],
  expected: string,
) {
  const unreviewed = db
    .query(
      "SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('user','account','session','verification') LIMIT 1",
    )
    .get();

  if (unreviewed)
    throw failed(
      "An unreviewed SQLite trigger can modify records during replay. Inspect it before transferring writer ownership.",
    );
  db.exec(`CREATE TABLE IF NOT EXISTS jyi_auth_replay (
    generation TEXT NOT NULL, txn TEXT NOT NULL, ordinal INTEGER NOT NULL UNIQUE,
    readback TEXT NOT NULL, PRIMARY KEY(generation,txn))`);

  const head = db
    .query<{ generation: string; ordinal: number; readback: string }, []>(
      "SELECT generation,ordinal,readback FROM jyi_auth_replay ORDER BY ordinal DESC LIMIT 1",
    )
    .get();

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
    db.run("INSERT INTO jyi_auth_replay (generation,txn,ordinal,readback) VALUES (?,?,?,?)", [
      baseline,
      event.txn,
      event.ordinal,
      generation(readSqlite(db)),
    ]);
  }

  const destination = readSqlite(db);
  const actual = generation(destination);

  if (actual !== expected || db.query("PRAGMA foreign_key_check").get())
    throw failed(
      "Reverse replay readback or foreign keys differ. Revert writer handoff and reconcile the remaining transfers.",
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

      const [base] = yield* sql<{
        generation: string;
      }>`SELECT generation FROM auth_transfer.baseline WHERE singleton`;

      const source = generation(baseline);

      if (base?.generation !== source)
        return yield* failed("Selected archive does not match the armed auth generation.");
      using encoder = new Database(":memory:");
      const events = yield* history(encoder);
      const expected = generation(yield* readPostgres(encoder));

      return yield* safely(() => {
        using db = new Database(target, { readwrite: true });
        db.exec("PRAGMA foreign_keys=ON");

        return db.transaction(() => applyHistory(db, source, events, expected)).immediate();
      }, "SQLite rollback verification failed. Its prior rows and replay markers were preserved.");
    }),
  );
});
