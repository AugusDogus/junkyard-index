import type { SqlClient, Statement } from "effect/sql";
import type { BuyerAccess, HiddenYard } from "./buyer-access.ts";

// Both branches use the same snapshot as the page. An invalidated receipt
// selects the exact vehicle counts until publication verifies the totals again.
export function defaultCountRows(
  sql: SqlClient.SqlClient,
  hiddenSources: BuyerAccess["hiddenSources"],
  receiptTotals: Statement.Fragment,
  exactVehicleCounts: Statement.Fragment,
  years: { readonly minimumYear: number | null; readonly maximumYear: number | null },
  hiddenYards: readonly HiddenYard[] = [],
) {
  const visible = hiddenSources.length ? sql`WHERE source NOT IN ${sql.in(hiddenSources)}` : sql``;

  // The year index can disprove coverage with a single row. A NULL year
  // also falls outside either bound in the page predicate.
  const outside = [];

  if (years.minimumYear !== null) outside.push(sql`year < ${years.minimumYear}`);

  if (years.maximumYear !== null) outside.push(sql`year > ${years.maximumYear}`);

  const covered = outside.length
    ? sql`valid AND NOT EXISTS (SELECT FROM search.vehicle WHERE year IS NULL)
        AND ${sql.and(outside.map((range) => sql`NOT EXISTS (SELECT FROM search.vehicle WHERE ${range})`))}`
    : sql`valid`;

  const yardFilters = [sql`vehicles > 0`];

  if (hiddenSources.length) yardFilters.push(sql`source NOT IN ${sql.in(hiddenSources)}`);

  for (const yard of hiddenYards)
    yardFilters.push(sql`NOT (source = ${yard.source} AND location_code = ${yard.code})`);

  // When a multi-yard source hides individual yards, search.yard_point provides
  // exact per-yard totals (~450 rows, trigger-maintained) without scanning search.vehicle.
  const countedFrom = hiddenYards.length
    ? sql`search.yard_point WHERE ${sql.and(yardFilters)}`
    : sql`receipt, jsonb_to_recordset(receipt.groups) AS counts(source text,service text,vehicles int) ${visible}`;

  return sql`WITH receipt AS MATERIALIZED (
      SELECT groups FROM search.default_count_receipt WHERE singleton AND ${covered}
    )
    SELECT f.* FROM (
      SELECT ${receiptTotals}
        FROM ${countedFrom}
    ) f WHERE EXISTS (SELECT FROM receipt)
    UNION ALL
    SELECT v.* FROM (${exactVehicleCounts}) v WHERE NOT EXISTS (SELECT FROM receipt)`;
}
