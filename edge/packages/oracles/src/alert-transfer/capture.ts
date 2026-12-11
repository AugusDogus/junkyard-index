import { Effect, Redacted, Schema } from "effect";
import { generation, readSqlite, safely, failed } from "../auth-transfer/snapshot.ts";
import { openSqlite, type AuthSqlite } from "../auth-transfer/sqlite.ts";
import { sealTransfer, unsealTransfer } from "../auth-transfer/sealed.ts";
import { AlertRows, alertReceipts, digest, readAlerts, readTable, receipt } from "./layout.ts";

const Rows = Schema.Array(Schema.String);

const Horizon = Schema.Struct({
  publication: Schema.Natural,
  projected: Schema.Natural,
  allocated: Schema.Natural,
});

const DependencyRows = Schema.Struct({
  ingestion_run: Rows,
  ingestion_projector_checkpoint: Rows,
  vehicle_change_v2: Rows,
});

export type DependencyRows = typeof DependencyRows.Type;

const Capture = Schema.Struct({
  version: Schema.Literal(1),
  authGeneration: Schema.String,
  rows: AlertRows,
  dependencies: DependencyRows,
  horizon: Horizon,
});

export type Capture = typeof Capture.Type;

export const readHorizon = (db: AuthSqlite) => {
  const [row] = Schema.decodeUnknownSync(Schema.Array(Horizon))(
    db
      .prepare(`SELECT
    coalesce((SELECT max(publication_sequence) FROM ingestion_run),0) AS publication,
    coalesce((SELECT last_processed_change_id FROM ingestion_projector_checkpoint WHERE name='search-projector'),0) AS projected,
    coalesce((SELECT seq FROM sqlite_sequence WHERE name='vehicle_change_v2'),0) AS allocated`)
      .all(),
  );

  if (!row || row.projected > row.allocated)
    throw failed("Legacy outbox watermark exceeds its allocation. Review the fenced projector.");

  return row;
};

function confirmFenced(db: AuthSqlite) {
  const blockers = db
    .prepare(`SELECT 1 WHERE
    EXISTS(SELECT 1 FROM ingestion_run WHERE active_slot IS NOT NULL OR status='running' OR full_reindex_required<>0)
    OR EXISTS(SELECT 1 FROM ingestion_projector_checkpoint WHERE name='search-projector' AND kind<>'outbox')
    OR EXISTS(SELECT 1 FROM vehicle_change_v2 WHERE id>coalesce((SELECT seq FROM sqlite_sequence WHERE name='vehicle_change_v2'),0) OR id>coalesce((SELECT last_processed_change_id FROM ingestion_projector_checkpoint WHERE name='search-projector'),0))
    OR EXISTS(SELECT 1 FROM saved_search WHERE processing_lock IS NOT NULL)
    OR EXISTS(SELECT 1 FROM search_notification_intent WHERE status NOT IN ('pending','delivered','cancelled') OR (status='pending' AND attempts>0) OR claim_token IS NOT NULL)
    OR EXISTS(SELECT 1 FROM search_notification_intent WHERE (run_id IS NULL)=(alert_check_id IS NULL))
    OR EXISTS(SELECT 1 FROM search_notification_intent i JOIN saved_search s ON s.id=i.saved_search_id WHERE s.user_id<>i.user_id)
    OR EXISTS(SELECT 1 FROM saved_search WHERE max(email_start_sequence,discord_start_sequence,last_matched_publication_sequence)>(SELECT coalesce(max(publication_sequence),0) FROM ingestion_run))
    OR EXISTS(SELECT 1 FROM search_notification_intent WHERE publication_sequence>(SELECT coalesce(max(publication_sequence),0) FROM ingestion_run))
    `)
    .get();

  if (blockers)
    throw failed(
      "Alert handoff is blocked by pending publication, unsettled delivery, lock, or an inconsistent owner or cursor. Drain and reconcile the fenced source.",
    );

  for (const name of [
    "saved_search",
    "search_alert_check",
    "search_notification_intent",
    "search_notification_delivery",
    "vehicle_change_v2",
  ])
    if (db.prepare(`PRAGMA foreign_key_check("${name}")`).get())
      throw failed(`Unresolved ${name} foreign key in the fenced source.`);
}

export const captureAlertFile = (path: string) =>
  safely(() => {
    using file = openSqlite({ path, mode: "ro" });
    const db = file.db;

    return db.transaction(() => {
      confirmFenced(db);

      return {
        version: 1 as const,
        authGeneration: generation(readSqlite(db)),
        rows: readAlerts(db),
        dependencies: {
          ingestion_run: readTable(db, "ingestion_run"),
          ingestion_projector_checkpoint: readTable(db, "ingestion_projector_checkpoint"),
          vehicle_change_v2: readTable(db, "vehicle_change_v2"),
        },
        horizon: readHorizon(db),
      };
    })();
  }, "Cannot capture the fenced legacy alert state. Verify the backup, source catalog and final projector receipts.");

export const dependencyDigest = (rows: DependencyRows) =>
  digest(
    JSON.stringify([
      receipt("ingestion_run", rows.ingestion_run),
      receipt("ingestion_projector_checkpoint", rows.ingestion_projector_checkpoint),
      receipt("vehicle_change_v2", rows.vehicle_change_v2),
    ]),
  );

export const captureId = (capture: Capture) =>
  digest(
    JSON.stringify([
      capture.authGeneration,
      alertReceipts(capture.rows),
      dependencyDigest(capture.dependencies),
      capture.horizon,
    ]),
  );

export const sealAlerts = (path: string, capture: Capture, key: Redacted.Redacted<string>) =>
  sealTransfer(path, JSON.stringify({ capture, generation: captureId(capture) }), key);

export const openAlerts = (path: string, key: Redacted.Redacted<string>) =>
  unsealTransfer(path, key).pipe(
    Effect.flatMap((text) =>
      safely(() => {
        const data = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Struct({ capture: Capture, generation: Schema.String })),
        )(text);

        if (data.generation !== captureId(data.capture))
          throw failed("Alert archive generation mismatch.");

        return data.capture;
      }, "Invalid encrypted alert capture. Restore the verified original."),
    ),
  );
