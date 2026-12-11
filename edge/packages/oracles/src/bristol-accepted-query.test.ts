import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { bristolAcceptedQuery } from "./bristol-accepted-query.ts";

test("selects the latest accepted inventory publication by publication time", () => {
  using database = new Database(":memory:");

  database.exec(`
    CREATE TABLE ingestion_run(id TEXT PRIMARY KEY,inventory_published_at INTEGER,search_published_at INTEGER);
    CREATE TABLE ingestion_source_run(id TEXT PRIMARY KEY,source TEXT,run_id TEXT,status TEXT,acceptance_status TEXT,unique_vehicles INTEGER);
    CREATE INDEX ingestion_source_run_source_started_at_idx ON ingestion_source_run(source);
    INSERT INTO ingestion_run VALUES ('first',1,500),('last',2,NULL),('rejected',3,3),('failed',4,4),('unpublished',NULL,6),('unrelated',9,9);
    INSERT INTO ingestion_source_run SELECT id,
      CASE WHEN id='unrelated' THEN 'other' ELSE 'alshned' END,id,
      CASE WHEN id='failed' THEN 'error' ELSE 'success' END,
      CASE WHEN id='rejected' THEN 'rejected' ELSE 'accepted' END, CASE WHEN id='last' THEN 41 ELSE 9 END FROM ingestion_run;
  `);
  const result = database.prepare(bristolAcceptedQuery).values();

  expect(result).toEqual([
    [
      JSON.stringify({
        examined: 5,
        latest: [
          {
            source: "alshned",
            runId: "last",
            sourceRunId: "last",
            status: "success",
            acceptanceStatus: "accepted",
            publishedAt: 2,
            uniqueVehicles: 41,
          },
        ],
      }),
    ],
  ]);
});
