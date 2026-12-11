import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  columns,
  kind,
  mutable,
  orderBy,
  rowValues,
  type Mutable,
  type AlertRows,
} from "./layout.ts";
import { failed } from "../auth-transfer/snapshot.ts";

export const project = (table: Mutable) =>
  `json_build_array(${columns[table]
    .map((name) => {
      const v = `r."${name}"`;

      if (kind(name) === "timestamp") return `(extract(epoch from ${v})*1000)::bigint`;

      if (kind(name) === "boolean") return `${v}::int`;

      return v;
    })
    .join(",")})::text`;

// These four source tables use only SQLite INTEGER, TEXT and NULL storage.
// Source receipts use compact JSON arrays without the spacing of json_build_array.
export const canonical = (table: Mutable, text: string) => {
  const values = rowValues(table, text);

  return JSON.stringify(values);
};

export const pgAlerts = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows: Record<Mutable, string[]> = {
    saved_search: [],
    search_alert_check: [],
    search_notification_intent: [],
    search_notification_delivery: [],
  };

  for (const t of mutable) {
    const ordered = orderBy(t)
      .split(",")
      .map((field) => field + ' COLLATE "C"')
      .join(",");

    const records = yield* sql.unsafe<{ row: string }>(
      `SELECT ${project(t)} AS row FROM alerts."${t}" r ORDER BY ${ordered}`,
    );

    rows[t] = records.map((r) => canonical(t, r.row));
  }

  return rows satisfies AlertRows;
});

export const insertAlerts = Effect.fnUntraced(function* (rows: AlertRows) {
  const sql = yield* SqlClient.SqlClient;

  for (const t of mutable) {
    const names = columns[t];

    const params = names.map((name, i) => {
      const p = "$" + (i + 1);

      if (kind(name) === "timestamp")
        return `timestamptz 'epoch' + (${p}::text || ' milliseconds')::interval`;

      if (kind(name) === "boolean") return `${p}::int::boolean`;

      return p;
    });

    const insert = `INSERT INTO alerts."${t}" (${names.map((n) => `"${n}"`).join(",")}) VALUES (${params.join(",")})`;

    for (const row of rows[t]) yield* sql.unsafe(insert, rowValues(t, row));
  }
});

const lockState = (mode: "SHARE" | "EXCLUSIVE") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(`LOCK TABLE inventory.crawl_publication,auth_transfer.baseline,auth_transfer.event,
    auth."user",auth.account,auth.session,auth.verification,alerts.transfer_generation,alerts.search_publication,
    alerts.legacy_ingestion_run,alerts.legacy_projector_checkpoint,alerts.legacy_change_outbox,
    alerts.saved_search,alerts.search_alert_check,alerts.search_notification_intent,alerts.search_notification_delivery,alerts.transfer_event IN ${mode} MODE`);
  });

const confirmNoSending = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    uncertain: boolean;
  }>`SELECT EXISTS(SELECT 1 FROM alerts.search_notification_intent WHERE status NOT IN ('pending','delivered','cancelled') OR (status='pending' AND attempts>0) OR claim_token IS NOT NULL)
    OR EXISTS(SELECT 1 FROM alerts.saved_search WHERE processing_lock IS NOT NULL) AS uncertain`;

  if (!Schema.is(Schema.Literal(false))(row?.uncertain))
    return yield* failed(
      "Alert handoff has unsettled deliveries or processing locks. Reconcile externally before replay.",
    );
});

export const lockForImport = lockState("EXCLUSIVE");

export const lockForRollback = Effect.gen(function* () {
  yield* lockState("SHARE");
  yield* confirmNoSending;
});
