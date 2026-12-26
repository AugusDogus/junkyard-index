import { YardFreshness } from "@junkyard-index/inventory/yard-freshness";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const YardUpdatedRow = Schema.Struct({
  source: Schema.String,
  code: Schema.String,
  updatedAt: Schema.Finite,
});

const YardUpdatedRows = Schema.Array(YardUpdatedRow);

export const readPageYardConfirmations = Effect.fnUntraced(function* (
  pairs: readonly { readonly source: string; readonly code: string }[],
  preloaded?: ReadonlyMap<string, number | null>,
) {
  if (preloaded !== undefined) return preloaded;

  if (pairs.length === 0) return new Map<string, number | null>();

  const sql = yield* SqlClient.SqlClient;

  const hasYardTable =
    yield* sql`SELECT FROM pg_catalog.pg_tables WHERE schemaname='inventory' AND tablename='yard'`;

  if (hasYardTable.length === 0) return new Map<string, number | null>();

  const rows = yield* Schema.decodeUnknownEffect(YardUpdatedRows)(
    yield* sql`SELECT y.source, y.code, y.updated_at::float8 AS "updatedAt"
      FROM jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) k(source text, code text)
      JOIN inventory.yard y ON (y.source, y.code) = (k.source, k.code)`,
  );

  const byYard = new Map<string, number | null>();

  for (const row of rows) {
    byYard.set(
      YardFreshness.yardKey(row.source, row.code),
      row.updatedAt > 0 ? row.updatedAt : null,
    );
  }

  return byYard;
});

export function staleConfirmedAt(
  confirmations: ReadonlyMap<string, number | null>,
  source: string,
  code: string,
  now: number,
): number | undefined {
  const confirmedAt = confirmations.get(YardFreshness.yardKey(source, code)) ?? null;

  if (confirmedAt === null || !YardFreshness.isStaleLabel(confirmedAt, now)) return undefined;

  return Math.trunc(confirmedAt);
}
