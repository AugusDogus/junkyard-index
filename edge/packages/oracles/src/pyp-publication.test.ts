import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { publicationQuery } from "./pyp-publication.ts";

test("reads only both exact ordinary primary keys and requires source acceptance and inventory publication", () => {
  using db = new Database(":memory:");
  db.exec(`
    CREATE TABLE ingestion_run(id TEXT PRIMARY KEY, inventory_published_at INTEGER, active_slot INTEGER, workflow_run_id TEXT);
    CREATE TABLE ingestion_source_run(id TEXT PRIMARY KEY,run_id TEXT,source TEXT,status TEXT,acceptance_status TEXT,
      started_at INTEGER,completed_at INTEGER,pyp_native_receipt_head TEXT,pages_processed INTEGER,unique_vehicles INTEGER,
      next_cursor TEXT,snapshot_chunks TEXT);
  `);
  const id = crypto.randomUUID();
  db.query("INSERT INTO ingestion_run VALUES(?,30,NULL,'wrun_fixture')").run(id);
  db.query(
    "INSERT INTO ingestion_source_run VALUES(?,?,'pyp','success','accepted',10,20,?,20,1,'{}','[]')",
  ).run(id + ":pyp", id, "a".repeat(64));

  const stored = {
    storeCodes: Array.from({ length: 20 }, (_, i) => String(i + 100)),
    storeIndex: 20,
    page: 0,
    nativeReceiptHead: "b".repeat(64),
  };

  db.query("UPDATE ingestion_source_run SET next_cursor=?").run(JSON.stringify(stored));

  for (const storage of ["cursor", "column"] as const) {
    const [row] = db.query(publicationQuery(id, storage)).values();
    expect(JSON.parse(String(row?.[0]))).toMatchObject({
      head: (storage === "cursor" ? "b" : "a").repeat(64),
      cursor: { source: "pyp", ...stored },
    });
  }

  db.exec("ALTER TABLE ingestion_source_run DROP COLUMN pyp_native_receipt_head");
  const sql = publicationQuery(id);

  const plans = db
    .query("EXPLAIN QUERY PLAN " + sql)
    .values()
    .map((row) => row.join(" "));

  expect(
    plans.filter((plan) =>
      /SEARCH .* USING INDEX sqlite_autoindex_ingestion_(source_)?run_1 \(id=\?\)/.test(plan),
    ),
  ).toHaveLength(2);
  expect(db.query(sql).values()).toHaveLength(1);

  for (const mutation of [
    "UPDATE ingestion_source_run SET status='partial'",
    "UPDATE ingestion_source_run SET acceptance_status='pending'",
    "UPDATE ingestion_source_run SET source='row52'",
    "UPDATE ingestion_source_run SET id='sibling:pyp'",
    "UPDATE ingestion_run SET inventory_published_at=NULL",
  ]) {
    db.exec("BEGIN");
    db.exec(mutation);
    expect(db.query(sql).values()).toEqual([]);
    db.exec("ROLLBACK");
  }

  expect(() => publicationQuery(id + "' OR 1=1")).toThrow();
});
