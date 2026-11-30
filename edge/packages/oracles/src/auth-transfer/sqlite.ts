import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import Libsql from "libsql";
import { Schema } from "effect";

export type AuthSqlite = Libsql.Database;

// The legacy app pins this libSQL build. Newer SQLite versions can spell the
// last digit of a REAL differently for %!.26g. Check the fenced server receipts too.
export function openSqlite(
  location: ":memory:" | { readonly path: string; readonly mode: "ro" | "rw" },
) {
  const uri = () => {
    if (location === ":memory:") return location;
    const url = pathToFileURL(realpathSync(location.path));
    url.searchParams.set("mode", location.mode);

    return url.href;
  };

  const db = new Libsql(uri());

  return { db, [Symbol.dispose]: () => db.close() };
}

const TextRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ row: Schema.String })));

export const sqlRows = (
  db: AuthSqlite,
  query: string,
  params: readonly (string | number | null)[] = [],
) => TextRows(db.prepare(query).all(...params)).map((item) => item.row);
