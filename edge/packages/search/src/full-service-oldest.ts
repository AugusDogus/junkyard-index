import type { SqlClient } from "effect/sql";
import type { BuyerAccess, HiddenYard } from "./buyer-access.ts";

export function fullServiceOldestPage(
  sql: SqlClient.SqlClient,
  hiddenSources: BuyerAccess["hiddenSources"],
  offset: number,
  hitsPerPage: number,
  hiddenYards: readonly HiddenYard[] = [],
) {
  const filters = [];

  if (hiddenSources.length) filters.push(sql`source NOT IN ${sql.in(hiddenSources)}`);

  for (const yard of hiddenYards)
    filters.push(sql`NOT (source = ${yard.source} AND location_code = ${yard.code})`);

  const visibility = filters.length ? sql`AND ${sql.and(filters)}` : sql``;
  const pageEnd = sql`(${offset}::bigint + ${hitsPerPage}::bigint)`;

  // The newest service index can scan arrival dates backward within a service
  // and known-date group. Read the last date cheaply, then take the lowest
  // VINs at that date in forward index order without sorting the entire tie.
  const groups = [1, 0].flatMap((known) =>
    ["full_service", "both"].map((service) => {
      const group = sql`known=${known} AND service=${service} ${visibility}`;

      return sql`(
        WITH cutoff AS MATERIALIZED (
          SELECT max(arrival_ts) AS value FROM (
            SELECT arrival_ts FROM search.vehicle WHERE ${group}
            ORDER BY arrival_ts ASC, vin DESC LIMIT ${pageEnd}
          ) sampled
        )
        SELECT known,arrival_ts,vin,card FROM search.vehicle
          WHERE ${group} AND arrival_ts < (SELECT value FROM cutoff)
        UNION ALL (
          SELECT known,arrival_ts,vin,card FROM search.vehicle
            WHERE ${group} AND arrival_ts = (SELECT value FROM cutoff)
            ORDER BY vin LIMIT ${pageEnd}
        )
      )`;
    }),
  );

  return sql`array_to_json(ARRAY(
    SELECT card FROM (${sql.join(" UNION ALL ")(groups)}) candidates
    ORDER BY known DESC,arrival_ts ASC,vin LIMIT ${hitsPerPage} OFFSET ${offset}
  ))`;
}
