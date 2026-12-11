import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createPolarAdmission = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE billing.polar_admission_base (
    singleton boolean PRIMARY KEY CHECK(singleton), legacy_generation text NOT NULL,
    environment text NOT NULL CHECK(environment IN ('production','sandbox')), organization_id text NOT NULL,
    polar_generation text NOT NULL, source_backup_sha256 text NOT NULL CHECK(source_backup_sha256 ~ '^[a-f0-9]{64}$'),
    auth_generation text NOT NULL, billing_generation text NOT NULL,
    snapshot_digest text NOT NULL CHECK(snapshot_digest ~ '^[a-f0-9]{64}$'))`;
  yield* sql`CREATE TABLE billing.polar_legacy_record (
    relation text NOT NULL, row_key text NOT NULL, row_image jsonb NOT NULL CHECK(jsonb_typeof(row_image)='object'),
    PRIMARY KEY(relation,row_key))`;
  yield* sql`CREATE UNIQUE INDEX legacy_polar_canonical_business ON billing.polar_legacy_record((row_image->>'business_key'))
    WHERE relation='polar_admission_delivery' AND row_key=row_image->>'canonical_delivery_id'`;
  yield* sql`CREATE INDEX legacy_polar_effects ON billing.polar_legacy_record((row_image->>'delivery_id'))
    WHERE relation='polar_admission_effect'`;
  yield* sql`CREATE TABLE billing.polar_settlement (
    delivery_id text NOT NULL, kind text NOT NULL, disposition text NOT NULL,
    evidence_sha256 text NOT NULL CHECK(evidence_sha256 ~ '^[a-f0-9]{64}$'),PRIMARY KEY(delivery_id,kind),
    FOREIGN KEY(delivery_id,kind) REFERENCES billing.polar_effect(delivery_id,kind),
    CHECK(disposition='confirmed' OR (disposition='disabled' AND kind='conversion')))`;
});
