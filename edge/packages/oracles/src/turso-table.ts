import { Schema } from "effect";

export const Column = Schema.Struct({ name: Schema.String, pk: Schema.Int });

const identifier = (value: string) => '"' + value.replaceAll('"', '""') + '"';

export function encodedRow(columns: readonly { readonly name: string }[]) {
  const cells = columns.map((column) => {
    const name = identifier(column.name);

    return `CASE typeof(${name}) WHEN 'blob' THEN json_object('blob',hex(${name})) WHEN 'real' THEN json_object('real',printf('%!.26g',${name})) ELSE ${name} END`;
  });

  return `json_array(${cells.join(",")})`;
}

export function rowQuery(
  table: string,
  columns: readonly (typeof Column.Type)[],
  encode: (row: string) => string,
) {
  const keys = columns.filter((c) => c.pk > 0).toSorted((a, b) => a.pk - b.pk);
  const order = (keys.length ? keys : columns).map((c) => identifier(c.name));

  return `SELECT ${encode(encodedRow(columns))} AS row FROM ${identifier(table)} ORDER BY ${order.join(",")}` as const;
}

export const tableQuery = (table: string, columns: readonly (typeof Column.Type)[]) =>
  rowQuery(table, columns, (row) => `lower(hex(sha256(${row})))`);
