type InventoryTable = "yard" | "vehicle";

const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const identifier = (value: string) => '"' + value.replaceAll('"', '""') + '"';

function records(table: InventoryTable, columns: readonly string[]) {
  const cells = columns.flatMap((column) => {
    const sql = identifier(column);

    // SQLite's JSON renderer rounds some binary64 coordinates. The alternate
    // printf form round-trips those bits while preserving a missing value.
    return [
      literal(column),
      column === "lat" || column === "lng"
        ? `CASE WHEN ${sql} IS NULL THEN NULL ELSE printf('%!.26g', ${sql}) END`
        : sql,
    ];
  });

  const yard = table === "yard";

  return `SELECT ${yard ? 0 : 1} AS priority, ${yard ? "source || char(0) || code" : "vin"} AS sort,
    json_object('table', '${table}', 'row', json_object(${cells.join(",")})) AS record FROM ${table}`;
}

export function inventoryQuery(yards: readonly string[], vehicles: readonly string[]) {
  // Both relations are read by the same SQLite statement and MVCC snapshot.
  return `SELECT record FROM (${records("yard", yards)} UNION ALL ${records("vehicle", vehicles)}) ORDER BY priority, sort` as const;
}
