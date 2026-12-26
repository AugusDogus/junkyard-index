import { Effect } from "effect";
import { SqlClient } from "effect/sql";

const alertTables = [
  "saved_search",
  "search_alert_check",
  "search_notification_intent",
  "search_notification_delivery",
] as const;

const authTables = ["user", "account", "session", "verification"] as const;

// Stage 1 of retiring the legacy Vercel + Turso cutover machinery: drop the three
// row-level rollback journals, their recording trigger functions, and their nine
// *_record triggers. Keep all three *_lock triggers and singleton generation rows
// intact until the Polar migration finishes and its webhook retires.
export const retireTursoRollbackJournals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  for (const table of alertTables) {
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS alert_transfer_record ON alerts."${table}"`);
  }

  for (const table of authTables) {
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS auth_transfer_record ON auth."${table}"`);
  }

  yield* sql`DROP TRIGGER IF EXISTS billing_operation_record ON billing.billing_operation`;

  yield* sql`DROP FUNCTION IF EXISTS alerts.record_transfer_change()`;
  yield* sql`DROP FUNCTION IF EXISTS auth_transfer.record_change()`;
  yield* sql`DROP FUNCTION IF EXISTS billing.record_operation_change()`;

  yield* sql`DROP TABLE IF EXISTS alerts.transfer_event`;
  yield* sql`DROP TABLE IF EXISTS auth_transfer.event`;
  yield* sql`DROP TABLE IF EXISTS billing.operation_event`;
});
