import { createClient, type Client } from "@libsql/client";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { INGESTION_SOURCES } from "~/lib/ingestion-source";
import { TEST_SCHEMA } from "./ingestion/durable-ingestion-test-fixtures";
import {
  projectCheckpoint,
  shadowCheckpointQuery,
} from "./search-hour-checkpoint";

async function readCheckpoint(client: Client) {
  const { rows } = await client.execute(shadowCheckpointQuery);
  expect(rows).toHaveLength(1);
  const cell = rows[0]?.[0];
  if (typeof cell !== "string")
    throw new Error("Expected one JSON checkpoint.");
  return projectCheckpoint(JSON.parse(cell));
}

test("the indexed production checkpoint preserves owner visibility and the source sampling limit", async () => {
  const client = createClient({ url: ":memory:" });
  try {
    await client.executeMultiple(TEST_SCHEMA);
    await client.executeMultiple(`
      CREATE TABLE state_recent_arrival (source TEXT);
      CREATE TABLE search_index_schema (index_name TEXT PRIMARY KEY, version INTEGER);
      CREATE TABLE ingestion_projector_checkpoint (
        name TEXT PRIMARY KEY, kind TEXT, last_processed_change_id INTEGER,
        updated_at INTEGER, last_success_at INTEGER, blocked_until INTEGER
      );
      CREATE INDEX ingestion_run_search_published_at_idx ON ingestion_run(search_published_at);
    `);
    for (const filename of [
      "0014_source_run_started_at_idx.sql",
      "0025_search_projector.sql",
      "0029_admin_run_covering_indexes.sql",
      "0030_source_control.sql",
      "0034_turso_read_indexes.sql",
    ]) {
      await client.executeMultiple(
        readFileSync(
          new URL(`../../drizzle/${filename}`, import.meta.url),
          "utf8",
        ),
      );
    }
    const plan = await client.execute(
      "EXPLAIN QUERY PLAN " + shadowCheckpointQuery,
    );
    const details = plan.rows.map((row) => String(row.detail)).join("\n");
    expect(details).toMatch(
      /SEARCH ingestion_source_run USING COVERING INDEX ingestion_source_run_source_started_at_idx \(source=\? AND started_at>\?\)/,
    );
    expect(details).toContain(
      "SEARCH r USING COVERING INDEX ingestion_run_admin_idx",
    );
    expect(details).toContain("USING INDEX search_index_generation_live_idx");
    expect(details).toContain("USING INDEX search_index_generation_active_idx");

    const empty = await readCheckpoint(client);
    expect(empty.sourceSamples).toHaveLength(INGESTION_SOURCES.length);
    expect(empty.projection).toBe("missing-checkpoint");
    expect(empty.historicalRequestGeneration).toBe("unknown");
    // The production source-control migration inserts this owner-hidden yard source.
    expect(empty.visibility).toEqual({
      status: "observed",
      hiddenSources: ["meeks"],
    });
    expect(empty.liveGeneration).toBeNull();
    expect(empty.inFlightGeneration).toBeNull();

    const now = Date.now();
    await client.execute({
      sql: `INSERT INTO ingestion_run (
        id, source, status, started_at, last_progress_at, inventory_published_at
      ) VALUES ('run','pyp','success',?,?,?)`,
      args: [now, now, now],
    });
    await client.execute({
      sql: `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<64)
        INSERT INTO ingestion_source_run (id,run_id,source,status,acceptance_status,started_at)
        SELECT 'recent-' || i,'run','pyp','success','accepted',?-i FROM n`,
      args: [now],
    });
    await client.execute({
      sql: `INSERT INTO ingestion_source_run (id,run_id,source,status,acceptance_status,started_at)
        VALUES ('outside','run','pyp','success','accepted',?)`,
      args: [now - 15 * 86400000],
    });
    const bounded = await readCheckpoint(client);
    expect(bounded.sourceSamples.find((s) => s.source === "pyp")).toEqual({
      source: "pyp",
      ownerHidden: 0,
      examined: 64,
      publishedAt: now,
    });
    await client.execute({
      sql: `INSERT INTO ingestion_source_run (id,run_id,source,status,acceptance_status,started_at)
        VALUES ('overflow','run','pyp','error','rejected',?)`,
      args: [now],
    });
    const truncated = await readCheckpoint(client);
    expect(truncated.sourceSamples.find((s) => s.source === "pyp")).toEqual({
      source: "pyp",
      ownerHidden: 0,
      examined: 65,
      publishedAt: null,
    });
    expect(truncated.visibility).toEqual({
      status: "source-lookback-truncated",
      incompleteSources: ["pyp"],
    });
  } finally {
    client.close();
  }
});
