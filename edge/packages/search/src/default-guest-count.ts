import type { SqlClient, Statement } from "effect/sql";
import type { BuyerAccess } from "./buyer-access.ts";

// Only the default guest query has this pair of counts. A single SQL statement
// reads the receipt, the chosen count source, and the ordered cards together.
export function defaultGuestCountRows(
  sql: SqlClient.SqlClient,
  hiddenSources: BuyerAccess["hiddenSources"],
  exactVehicleCounts: Statement.Fragment,
) {
  const visible = hiddenSources.length ? sql`WHERE source NOT IN ${sql.in(hiddenSources)}` : sql``;

  return sql`WITH receipt AS MATERIALIZED (
      SELECT groups FROM search.default_count_receipt WHERE singleton AND valid
    )
    SELECT f.* FROM (
      SELECT coalesce(sum(vehicles) FILTER (WHERE service IN ('self_service','both')),0)::int AS "nbHits",
        coalesce(sum(vehicles) FILTER (WHERE service='full_service'),0)::int AS "extraFullServiceCount"
        FROM receipt, jsonb_to_recordset(receipt.groups) AS counts(source text,service text,vehicles int) ${visible}
    ) f WHERE EXISTS (SELECT FROM receipt)
    UNION ALL
    SELECT v.* FROM (${exactVehicleCounts}) v WHERE NOT EXISTS (SELECT FROM receipt)`;
}
