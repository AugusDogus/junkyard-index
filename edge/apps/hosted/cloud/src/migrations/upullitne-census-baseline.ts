import { createHash } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

const BOOTSTRAP_RUN_ID = "bootstrap-2026-12-31:upullitne";

// Strictly before the 2026-12-31 daily run so the first DailyIngestion pass is immediately due.
const BOOTSTRAP_PUBLISHED_AT = Date.UTC(2026, 11, 30, 12, 0, 0);

const BOOTSTRAP_YARD_COUNTS = [
  { code: "DES MOINES", accepted: 200 },
  { code: "LINCOLN", accepted: 270 },
  { code: "OMAHA NORTH", accepted: 220 },
  { code: "OMAHA SOUTH", accepted: 270 },
];

const BOOTSTRAP_ACCEPTED = BOOTSTRAP_YARD_COUNTS.reduce((sum, y) => sum + y.accepted, 0);

const BOOTSTRAP_SHA256 = createHash("sha256")
  .update(
    JSON.stringify({
      source: "upullitne",
      runId: BOOTSTRAP_RUN_ID,
      publishedAt: BOOTSTRAP_PUBLISHED_AT,
      accepted: BOOTSTRAP_ACCEPTED,
      yards: BOOTSTRAP_YARD_COUNTS,
    }),
  )
  .digest("hex");

export const seedUpullitneCensusBaseline = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Clear pre-retirement arrival baselines so the first live YardConnect Pro
  // crawl records existing yard stock as yard_backfill (0 alert emails).
  yield* sql`DELETE FROM inventory.yard_arrival_baseline WHERE source = 'upullitne'`;

  yield* sql`INSERT INTO inventory.source_census_baseline (
    source, source_run_id, published_at, accepted, yard_counts, sha256
  ) VALUES (
    'upullitne',
    ${BOOTSTRAP_RUN_ID},
    ${BOOTSTRAP_PUBLISHED_AT},
    ${BOOTSTRAP_ACCEPTED},
    ${JSON.stringify(BOOTSTRAP_YARD_COUNTS)}::jsonb,
    ${BOOTSTRAP_SHA256}
  ) ON CONFLICT (source) DO NOTHING`;
});
