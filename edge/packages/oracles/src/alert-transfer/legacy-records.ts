import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { failed } from "../auth-transfer/snapshot.ts";
import { columns, dependencies, rowValues } from "./layout.ts";
import type { DependencyRows } from "./capture.ts";

const recordTables = {
  ingestion_run: ["legacy_ingestion_run", "id"],
  ingestion_projector_checkpoint: ["legacy_projector_checkpoint", "name"],
  vehicle_change_v2: ["legacy_change_outbox", "id"],
} as const;

type LegacyRows = { [K in keyof DependencyRows]: string[] };

export const pgDependencies = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  const out: LegacyRows = {
    ingestion_run: [],
    ingestion_projector_checkpoint: [],
    vehicle_change_v2: [],
  };

  for (const t of dependencies) {
    const [target, key] = recordTables[t];

    const records = yield* sql.unsafe<{ source_record: unknown }>(
      `SELECT source_record FROM alerts.${target} ORDER BY "${key}"${t === "vehicle_change_v2" ? "" : ' COLLATE "C"'}`,
    );

    for (const record of records) {
      const object = Schema.decodeUnknownSync(
        Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Null, Schema.Int])),
      )(record.source_record);

      if (
        Object.keys(object).length !== columns[t].length ||
        columns[t].some((name) => !Object.hasOwn(object, name))
      )
        return yield* failed("Legacy dependency has unreviewed columns or an incomplete record.");
      out[t].push(JSON.stringify(columns[t].map((name) => object[name])));
    }
  }

  return out satisfies DependencyRows;
});

export const insertDependencies = Effect.fnUntraced(function* (records: DependencyRows) {
  const sql = yield* SqlClient.SqlClient;

  for (const t of dependencies) {
    const [target, key] = recordTables[t];

    for (const text of records[t]) {
      const cells = rowValues(t, text);
      const obj = Object.fromEntries(columns[t].map((name, i) => [name, cells[i]]));
      yield* sql.unsafe(
        `INSERT INTO alerts.${target} ("${key}",source_record) VALUES ($1,$2::jsonb)`,
        [obj[key], JSON.stringify(obj)],
      );
    }
  }
});
