import type { SqlClient, Statement } from "effect/sql";
import type { BuyerAccess } from "./buyer-access.ts";

// Both branches use the same snapshot as the page. An invalidated receipt
// selects the exact vehicle counts until publication verifies the totals again.
export function defaultCountRows(
  sql: SqlClient.SqlClient,
  hiddenSources: BuyerAccess["hiddenSources"],
  receiptTotals: Statement.Fragment,
  exactVehicleCounts: Statement.Fragment,
) {
  const visible = hiddenSources.length ? sql`WHERE source NOT IN ${sql.in(hiddenSources)}` : sql``;

  return sql`WITH receipt AS MATERIALIZED (
      SELECT groups FROM search.default_count_receipt WHERE singleton AND valid
    )
    SELECT f.* FROM (
      SELECT ${receiptTotals}
        FROM receipt, jsonb_to_recordset(receipt.groups) AS counts(source text,service text,vehicles int) ${visible}
    ) f WHERE EXISTS (SELECT FROM receipt)
    UNION ALL
    SELECT v.* FROM (${exactVehicleCounts}) v WHERE NOT EXISTS (SELECT FROM receipt)`;
}
