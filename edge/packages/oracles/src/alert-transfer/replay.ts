import type { Archive } from "../polar-transfer/archive.ts";
import { prepareAdmissionReplay } from "../polar-transfer/replay.ts";
import { rollbackLedger, requireNoLedger } from "../polar-transfer/rollback-state.ts";
import { requireUnarmedBilling } from "../billing-transfer/fence.ts";
import type { BillingCapture } from "../billing-transfer/capture.ts";
import { billingHistory } from "../billing-transfer/history.ts";
import { prepareBillingReplay } from "../billing-transfer/replay.ts";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { openSqlite, type AuthSqlite } from "../auth-transfer/sqlite.ts";
import { failed, generation, safely, type Snapshot } from "../auth-transfer/snapshot.ts";
import { readPostgres } from "../auth-transfer/postgres.ts";
import { replayAuthImage } from "../auth-transfer/replay.ts";
import { history as authHistory } from "../auth-transfer/history.ts";
import { captureId, dependencyDigest, readHorizon, type Capture } from "./capture.ts";
import { lockForRollback, pgAlerts } from "./database.ts";
import { pgDependencies } from "./legacy-records.ts";
import { alertReceipts, digest, mutable, readAlerts, readTable } from "./layout.ts";
import { applyAlert } from "./apply.ts";
import { publications, readHistory, type Publication } from "./history.ts";

const Marker = Schema.Struct({
  generation: Schema.String,
  watermark: Schema.Natural,
  receipt: Schema.String,
  dependency: Schema.String,
  publication: Schema.Natural,
});

const readMarker = (db: AuthSqlite) =>
  Schema.decodeUnknownSync(Schema.Array(Marker))(
    db
      .prepare(
        "SELECT generation,watermark,receipt,dependency,publication FROM jyi_alert_replay WHERE singleton=1",
      )
      .all(),
  )[0];

const localDependencies = (db: AuthSqlite) =>
  dependencyDigest({
    ingestion_run: readTable(db, "ingestion_run"),
    ingestion_projector_checkpoint: readTable(db, "ingestion_projector_checkpoint"),
    vehicle_change_v2: readTable(db, "vehicle_change_v2"),
  });

const localAlerts = (db: AuthSqlite) => digest(JSON.stringify(alertReceipts(readAlerts(db))));

function restorePublication(db: AuthSqlite, p: Publication) {
  // Legacy publication allocation reads MAX(ingestion_run.publication_sequence).
  // This completed receipt preserves the candidate searchable window and does not enqueue deliveries.
  const id = "edge-search-publication/" + p.sequence;
  db.prepare(`INSERT INTO ingestion_run(id,source,status,stage,started_at,last_progress_at,commit_started_at,
    inventory_published_at,search_published_at,released_at,completed_at,publication_sequence,accepted_sources,inventory_outcome)
    VALUES(?,?,'success','released',?,?,?,?,?,?,?,?,?,'published')`).run(
    id,
    p.source,
    p.committedAt,
    p.committedAt,
    p.committedAt,
    p.committedAt,
    p.committedAt,
    p.committedAt,
    p.committedAt,
    p.sequence,
    JSON.stringify([p.source]),
  );
}

export const replayAlerts = Effect.fnUntraced(function* (
  capture: Capture,
  auth: Snapshot,
  path: string,
  billing?: BillingCapture,
  admission?: Archive,
) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* lockForRollback;

      if (billing && billing.authGeneration !== capture.authGeneration)
        return yield* failed("Billing and alert archives belong to different account generations.");
      const ledger = billing ? yield* billingHistory(billing) : null;

      if (!ledger) yield* requireUnarmedBilling;

      if (
        admission &&
        (!billing ||
          billing.sourceBackupSha256 !== admission.backup ||
          generation(auth) !== admission.auth)
      )
        return yield* failed("Webhook archive differs from the fenced billing or account backup.");
      const webhook = admission ? yield* rollbackLedger(admission) : null;

      if (!webhook) yield* requireNoLedger;

      const [base] = yield* sql<{
        generation: string;
        auth_generation: string;
        source_sequence: string;
        current_sequence: string;
        projected_change: string;
        allocated_change: string;
      }>`SELECT generation,auth_generation,source_sequence::text,current_sequence::text,projected_change::text,allocated_change::text FROM alerts.transfer_generation WHERE singleton`;

      const id = captureId(capture);

      if (
        base?.generation !== id ||
        base.auth_generation !== generation(auth) ||
        capture.authGeneration !== base.auth_generation ||
        Number(base.source_sequence) !== capture.horizon.publication ||
        Number(base.projected_change) !== capture.horizon.projected ||
        Number(base.allocated_change) !== capture.horizon.allocated ||
        dependencyDigest(yield* pgDependencies()) !== dependencyDigest(capture.dependencies)
      )
        return yield* failed(
          "Alert rollback generation, source dependency history or auth baseline differs.",
        );
      const pubs = yield* publications(capture.horizon.publication, Number(base.current_sequence));
      const events = yield* readHistory;
      const destination = yield* pgAlerts();
      const expected = digest(JSON.stringify(alertReceipts(destination)));
      using encoder = openSqlite(":memory:");
      const accountEvents = yield* authHistory(encoder.db);
      const accountFinal = generation(yield* readPostgres(encoder.db));

      const result = yield* safely(() => {
        using file = openSqlite({ path, mode: "rw" });
        const db = file.db;
        db.exec("PRAGMA foreign_keys=ON");

        return db
          .transaction(() => {
            const unexpected = db
              .prepare(
                `SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('saved_search','search_alert_check','search_notification_intent','search_notification_delivery','ingestion_run') LIMIT 1`,
              )
              .get();

            if (unexpected)
              throw failed(
                "Unreviewed legacy alert trigger. Confirm its side effects before replay.",
              );
            db.exec(
              "CREATE TABLE IF NOT EXISTS jyi_alert_replay(singleton INTEGER PRIMARY KEY CHECK(singleton=1),generation TEXT NOT NULL,watermark INTEGER NOT NULL,receipt TEXT NOT NULL,dependency TEXT NOT NULL,publication INTEGER NOT NULL)",
            );
            const marker = readMarker(db);
            const from = marker?.watermark ?? 0;
            const pub = marker?.publication ?? capture.horizon.publication;

            if (
              (marker && marker.generation !== id) ||
              from > (events.at(-1)?.ordinal ?? 0) ||
              localAlerts(db) !==
                (marker?.receipt ?? digest(JSON.stringify(alertReceipts(capture.rows)))) ||
              localDependencies(db) !==
                (marker?.dependency ?? dependencyDigest(capture.dependencies))
            )
              throw failed(
                "Legacy alert recovery image has diverged. Preserve both fenced copies.",
              );
            const horizon = readHorizon(db);

            if (
              horizon.publication !== pub ||
              horizon.projected !== capture.horizon.projected ||
              horizon.allocated !== capture.horizon.allocated
            )
              throw failed("Legacy publication or outbox watermark changed after fencing.");
            // Both domains may change in one Postgres transaction (for example,
            // deleting an account). SQLite defers ownership checks until both logs
            // have been applied and commits the combined batch atomically.
            const pending = events.filter((event) => event.ordinal > from);
            const future = pubs.filter((p) => p.sequence > pub);

            for (const p of future) restorePublication(db, p);
            db.exec("PRAGMA defer_foreign_keys=ON");
            const cascades = new Set<string>();

            for (const [i, event] of pending.entries()) {
              applyAlert(db, event, cascades);

              if (pending[i + 1]?.txn !== event.txn && cascades.size)
                throw failed("An alert cascade lost its explicit journal tombstone.");
            }

            const restoreAdmission =
              admission && webhook ? prepareAdmissionReplay(db, admission, webhook.image) : null;

            const restoreBilling =
              billing && ledger
                ? prepareBillingReplay(
                    db,
                    billing,
                    ledger.history,
                    ledger.final,
                    Boolean(restoreAdmission),
                  )
                : null;

            const account = replayAuthImage(
              db,
              capture.authGeneration,
              accountEvents,
              accountFinal,
              restoreAdmission ? "fenced-polar" : "auth-only",
            );

            const result = localAlerts(db);
            const final = readHorizon(db);

            if (
              result !== expected ||
              final.publication !== Number(base.current_sequence) ||
              mutable.some((t) => db.prepare(`PRAGMA foreign_key_check("${t}")`).get())
            )
              throw failed(
                "Final alert readback, owner closure or publication cursor differs. Replay was rolled back.",
              );
            const watermark = events.at(-1)?.ordinal ?? 0;
            const billingResult = restoreBilling?.();
            const admissionResult = restoreAdmission?.();
            db.prepare(
              "INSERT INTO jyi_alert_replay VALUES(1,?,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET watermark=excluded.watermark,receipt=excluded.receipt,dependency=excluded.dependency,publication=excluded.publication",
            ).run(id, watermark, result, localDependencies(db), final.publication);

            return {
              generation: id,
              watermark,
              applied: pending.length,
              publicationReceipts: future.length,
              authChanges: account.applied,
              billing: billingResult,
              admission: admissionResult,
              horizon: final,
              tables: alertReceipts(readAlerts(db)),
            };
          })
          .immediate();
      }, "Alert replay failed. The recovery image and its previous replay markers were preserved.");

      if (webhook) yield* webhook.release;

      return result;
    }),
  );
});
