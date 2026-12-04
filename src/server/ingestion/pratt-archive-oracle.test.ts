import { createClient } from "@libsql/client";
import { expect, test } from "bun:test";
import { readPrattOracle } from "../../../scripts/rewrite/seal-pratt-day";
import { RECONCILIATION_TEST_SCHEMA } from "./durable-reconciliation-test-fixtures";

test("reads the immediately preceding Pratt publication as a receipt object", async () => {
  const db = createClient({ url: ":memory:" });
  const previous = "10000000-0000-4000-8000-000000000002";
  try {
    await db.executeMultiple(RECONCILIATION_TEST_SCHEMA);
    await db.executeMultiple(`
      INSERT INTO ingestion_run (id, source, status, stage, schedule_key, started_at,
        last_progress_at, commit_started_at, inventory_published_at, publication_sequence)
      VALUES
        ('10000000-0000-4000-8000-000000000001', 'pratt', 'success', 'released', '2026-12-01', 1, 4, 3, 4, 1),
        ('${previous}', 'pratt', 'success', 'released', '2026-12-02', 5, 8, 7, 8, 2),
        ('10000000-0000-4000-8000-000000000003', 'pratt', 'success', 'released', '2026-12-03', 9, 12, 11, 12, 3);
      INSERT INTO ingestion_source_run (id, run_id, source, status, acceptance_status, started_at,
        completed_at, pages_processed, vehicles_processed, unique_vehicles, start_cursor, next_cursor)
      SELECT id || ':pratt', id, 'pratt', 'success', 'accepted', started_at,
        started_at + 1, 1, publication_sequence, publication_sequence, '{}', '{}'
      FROM ingestion_run;
    `);

    const evidence = await readPrattOracle("2026-12-03", db);
    expect(evidence.previous).toEqual({
      runId: previous,
      sourceRunId: previous + ":pratt",
      publishedAt: 8,
      accepted: 2,
    });
  } finally {
    db.close();
  }
});
