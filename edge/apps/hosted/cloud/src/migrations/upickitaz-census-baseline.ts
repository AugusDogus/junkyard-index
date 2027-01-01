import { createHash } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

const BOOTSTRAP_RUN_ID = "bootstrap-2027-01-01:upickitaz";

// Strictly before the 2027-01-01 daily run so the first DailyIngestion pass is immediately due.
const BOOTSTRAP_PUBLISHED_AT = Date.UTC(2026, 11, 31, 12, 0, 0);

const BOOTSTRAP_YARD_COUNTS = [
  { code: "FLAGSTAFF", accepted: 782 },
  { code: "PRESCOTT VALLEY", accepted: 1_601 },
];

const BOOTSTRAP_ACCEPTED = BOOTSTRAP_YARD_COUNTS.reduce((sum, y) => sum + y.accepted, 0);

const BOOTSTRAP_SHA256 = createHash("sha256")
  .update(
    JSON.stringify({
      source: "upickitaz",
      runId: BOOTSTRAP_RUN_ID,
      publishedAt: BOOTSTRAP_PUBLISHED_AT,
      accepted: BOOTSTRAP_ACCEPTED,
      yards: BOOTSTRAP_YARD_COUNTS,
    }),
  )
  .digest("hex");

export const seedUpickitazCensusBaseline = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`INSERT INTO inventory.source_census_baseline (
    source, source_run_id, published_at, accepted, yard_counts, sha256
  ) VALUES (
    'upickitaz',
    ${BOOTSTRAP_RUN_ID},
    ${BOOTSTRAP_PUBLISHED_AT},
    ${BOOTSTRAP_ACCEPTED},
    ${JSON.stringify(BOOTSTRAP_YARD_COUNTS)}::jsonb,
    ${BOOTSTRAP_SHA256}
  ) ON CONFLICT (source) DO NOTHING`;
});
