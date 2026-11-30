import { Schema } from "effect";
import { failed } from "../auth-transfer/snapshot.ts";
import type { AuthSqlite } from "../auth-transfer/sqlite.ts";
import {
  Fields,
  recordOf,
  orderedImage,
  relations,
  tables,
  type Image,
  type RecordImage,
} from "./model.ts";

export function legacyImage(db: AuthSqlite): Image {
  const records: RecordImage[] = [];

  for (const relation of relations) {
    const layout = Schema.decodeUnknownSync(
      Schema.Array(Schema.Struct({ name: Schema.String, pk: Schema.Int })),
    )(db.prepare(`PRAGMA table_xinfo("${relation}")`).all());

    const names = Object.keys(tables[relation].fields);

    if (
      layout.length !== names.length ||
      layout.some(
        (c, i) =>
          c.name !== names[i] ||
          c.pk !== (i === 0 ? 1 : relation === "polar_admission_effect" && i === 1 ? 2 : 0),
      )
    )
      throw failed(
        "Unreviewed SQLite webhook columns or primary keys. Compare the fenced migration.",
      );

    if (db.prepare(`PRAGMA foreign_key_check("${relation}")`).get())
      throw failed("SQLite webhook ledger has an unresolved owner or foreign key.");

    const data = Schema.decodeUnknownSync(Schema.Array(Fields))(
      db.prepare(`SELECT * FROM "${relation}"`).all(),
    );

    for (const row of data) records.push(recordOf(relation, row));
  }

  return orderedImage(records);
}
