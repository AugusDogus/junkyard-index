import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { VisibilityCapture } from "@junkyard-index/inventory/source-visibility";
import { Schema } from "effect";
import { sourceVisibilityFields } from "./source-visibility-fields.ts";

test("compact authority reads accepted dates and owner flags without querying inventory", () => {
  const db = new Database(":memory:");

  try {
    db.exec(`CREATE TABLE source_control(source text,visibility text);
      CREATE TABLE ingestion_run(id integer primary key,inventory_published_at integer);
      CREATE TABLE ingestion_source_run(source text,run_id integer,started_at integer,acceptance_status text);
      CREATE INDEX recent_runs ON ingestion_source_run(started_at,source,acceptance_status,run_id);
      INSERT INTO source_control VALUES ('pyp','hidden'),('aero','shown');
      INSERT INTO ingestion_run VALUES (1,1000),(2,2000),(3,3000);
      INSERT INTO ingestion_source_run VALUES
       ('aero',1,unixepoch()*1000,'accepted'),('aero',2,unixepoch()*1000,'rejected'),('allied',3,0,'accepted');`);
    const statement = `SELECT json_object('capturedAt',10000,${sourceVisibilityFields}) AS value`;
    const result = db.query<{ value: string }, []>(statement).get();
    expect(
      Schema.decodeUnknownSync(Schema.fromJsonString(VisibilityCapture))(result?.value),
    ).toEqual({
      capturedAt: 10000,
      ownerHidden: ["pyp"],
      publications: [{ source: "aero", publishedAt: 1000 }],
    });
    const plan = db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${statement}`).all();
    expect(
      plan.some((row) => row.detail.includes("USING COVERING INDEX recent_runs (started_at>?)")),
    ).toBe(true);
  } finally {
    db.close();
  }
});
