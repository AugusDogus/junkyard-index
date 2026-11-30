import { createHash } from "node:crypto";
import { Schema } from "effect";
import { encodedRow } from "../turso-table.ts";
import { failed } from "../auth-transfer/snapshot.ts";
import { sqlRows, type AuthSqlite } from "../auth-transfer/sqlite.ts";

export const mutable = [
  "saved_search",
  "search_alert_check",
  "search_notification_intent",
  "search_notification_delivery",
] as const;

export type Mutable = (typeof mutable)[number];

export const dependencies = [
  "ingestion_run",
  "ingestion_projector_checkpoint",
  "vehicle_change_v2",
] as const;

export type Relation = Mutable | (typeof dependencies)[number];

export const columns = {
  saved_search: [
    "id",
    "user_id",
    "name",
    "query",
    "filters",
    "created_at",
    "updated_at",
    "email_alerts_enabled",
    "last_checked_at",
    "processing_lock",
    "discord_alerts_enabled",
    "search_match_version",
    "email_config_version",
    "discord_config_version",
    "email_start_sequence",
    "discord_start_sequence",
    "last_matched_publication_sequence",
    "alert_quarantined_at",
    "alert_quarantine_reason",
  ],
  search_alert_check: [
    "id",
    "day",
    "status",
    "checked_through",
    "search_cursor",
    "started_at",
    "last_progress_at",
    "completed_at",
  ],
  search_notification_intent: [
    "id",
    "run_id",
    "alert_check_id",
    "publication_sequence",
    "saved_search_id",
    "user_id",
    "channel",
    "search_match_version",
    "channel_config_version",
    "payload",
    "status",
    "attempts",
    "delivery_group_id",
    "claim_token",
    "claimed_at",
    "next_attempt_at",
    "last_error",
    "created_at",
    "delivered_at",
    "cancelled_at",
  ],
  search_notification_delivery: ["user_id", "channel", "delivered_at"],
  ingestion_run: [
    "id",
    "source",
    "status",
    "vehicles_upserted",
    "vehicles_deleted",
    "errors",
    "started_at",
    "completed_at",
    "schedule_key",
    "workflow_run_id",
    "stage",
    "active_slot",
    "reconciliation_cursor",
    "projector_cursor",
    "full_reindex_required",
    "full_reindex_cursor",
    "full_reindex_move_task_id",
    "alert_match_cursor",
    "accepted_sources",
    "inventory_outcome",
    "publication_sequence",
    "published_vehicle_count",
    "published_yard_count",
    "execution_errors",
    "last_progress_at",
    "inventory_published_at",
    "search_published_at",
    "alert_matching_completed_at",
    "released_at",
    "commit_started_at",
    "execution_failures",
    "ready_at",
  ],
  ingestion_projector_checkpoint: [
    "name",
    "last_processed_change_id",
    "updated_at",
    "kind",
    "job_cursor",
    "job_day",
    "blocked_until",
    "failure_count",
    "last_error_tag",
    "last_success_at",
  ],
  vehicle_change_v2: [
    "id",
    "run_id",
    "vin",
    "change_type",
    "payload",
    "payload_version",
    "created_at",
    "processed_at",
  ],
} as const;

export const keys = (table: Relation): readonly string[] => {
  if (table === "search_notification_delivery") return ["user_id", "channel"];

  if (table === "ingestion_projector_checkpoint") return ["name"];

  return ["id"];
};

export const kind = (name: string) => {
  if (name.endsWith("_at") || name === "processing_lock" || name === "checked_through")
    return "timestamp";

  if (name.endsWith("_enabled")) return "boolean";

  if (name.endsWith("_sequence") || name.endsWith("_version") || name === "attempts")
    return "integer";

  return "text";
};

const Cell = Schema.Union([Schema.Null, Schema.String, Schema.Int]);
const Cells = Schema.Array(Cell);

export const rowValues = (table: Relation, row: string) => {
  const values = Schema.decodeUnknownSync(Schema.fromJsonString(Cells))(row);

  if (values.length !== columns[table].length)
    throw failed("Alert row does not match its reviewed source columns.");

  return values;
};

export const encoded = (table: Relation) => encodedRow(columns[table].map((name) => ({ name })));

export const orderBy = (table: Relation) =>
  keys(table)
    .map((name) => `"${name}"`)
    .join(",");

export function readTable(db: AuthSqlite, table: Relation) {
  const layout = Schema.decodeUnknownSync(
    Schema.Array(Schema.Struct({ name: Schema.String, pk: Schema.Int })),
  )(db.prepare(`pragma table_info("${table}")`).all());

  if (
    layout.length !== columns[table].length ||
    layout.some((c, i) => c.name !== columns[table][i] || c.pk !== keys(table).indexOf(c.name) + 1)
  )
    throw failed(`Unreviewed ${table} layout. Compare the fenced catalog and capture again.`);

  return sqlRows(db, `SELECT ${encoded(table)} AS row FROM "${table}" ORDER BY ${orderBy(table)}`);
}

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function receipt(table: Relation | "billing_operation", rows: readonly string[]) {
  const hash = createHash("sha256");

  for (const row of rows) hash.update(createHash("sha256").update(row).digest());

  return { table, count: rows.length, sha256: hash.digest("hex") };
}

const Rows = Schema.Array(Schema.String);

export const AlertRows = Schema.Struct({
  saved_search: Rows,
  search_alert_check: Rows,
  search_notification_intent: Rows,
  search_notification_delivery: Rows,
});

export type AlertRows = typeof AlertRows.Type;

export const alertReceipts = (rows: AlertRows) => mutable.map((t) => receipt(t, rows[t]));

export const readAlerts = (db: AuthSqlite): AlertRows => ({
  saved_search: readTable(db, "saved_search"),
  search_alert_check: readTable(db, "search_alert_check"),
  search_notification_intent: readTable(db, "search_notification_intent"),
  search_notification_delivery: readTable(db, "search_notification_delivery"),
});
