import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { canonical, project } from "./database.ts";
import { mutable, type Mutable } from "./layout.ts";
import { failed } from "../auth-transfer/snapshot.ts";

export interface AlertEvent {
  readonly table: Mutable;
  readonly ordinal: number;
  readonly txn: string;
  readonly prior: string | null;
  readonly subsequent: string | null;
}

export const readHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const all: AlertEvent[] = [];

  for (const table of mutable) {
    const field = (f: "prior" | "subsequent") =>
      `CASE WHEN e.${f} IS NOT NULL THEN (SELECT ${project(table)} FROM jsonb_populate_record(NULL::alerts."${table}",e.${f}) r) END AS ${f}`;

    const rows = yield* sql.unsafe<{
      txn: string;
      ordinal: string;
      prior: string | null;
      subsequent: string | null;
    }>(
      `SELECT txn,ordinal::text,${field("prior")},${field("subsequent")} FROM alerts.transfer_event e WHERE relation=$1`,
      [table],
    );

    for (const row of rows)
      all.push({
        table,
        ordinal: Schema.decodeUnknownSync(Schema.Natural)(Number(row.ordinal)),
        txn: row.txn,
        prior: row.prior === null ? null : canonical(table, row.prior),
        subsequent: row.subsequent === null ? null : canonical(table, row.subsequent),
      });
  }

  return all.sort((a, b) => a.ordinal - b.ordinal);
});

const Publication = Schema.Struct({
  sequence: Schema.Natural,
  source: Schema.String,
  yard: Schema.String,
  day: Schema.String,
  committedAt: Schema.Natural,
  digest: Schema.String,
});

export type Publication = typeof Publication.Type;

export const publications = Effect.fnUntraced(function* (floor: number, current: number) {
  const sql = yield* SqlClient.SqlClient;

  const rows =
    yield* sql`SELECT p.sequence::double precision AS sequence,p.source,p.yard,p.day::text AS day,p.committed_at::double precision AS "committedAt",p.digest
    FROM alerts.search_publication p JOIN inventory.crawl_publication c USING(source,yard,day)
    WHERE p.committed_at=c.committed_at AND p.digest=c.digest ORDER BY p.sequence`;

  const checked = yield* Schema.decodeUnknownEffect(Schema.Array(Publication))(rows);

  if (
    checked.length !== current - floor ||
    checked.some((p, i) => p.sequence !== floor + i + 1 || !Number.isSafeInteger(p.sequence))
  )
    return yield* failed(
      "Candidate alert publication lineage is incomplete or inconsistent with inventory. Keep both writers fenced.",
    );

  return checked;
});
