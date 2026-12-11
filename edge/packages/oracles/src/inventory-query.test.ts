import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { inventoryQuery } from "./inventory-query.ts";

test("exports both relations in key order and round-trips binary64 coordinates", () => {
  const db = new Database(":memory:");

  try {
    db.exec(
      "CREATE TABLE yard(source TEXT, code TEXT, lat REAL); CREATE TABLE vehicle(vin TEXT,lng REAL)",
    );
    db.query("INSERT INTO yard VALUES ('a','b',NULL)").run();
    const coordinate = -81.12345678901234;
    db.query("INSERT INTO vehicle VALUES ('z',?)").run(coordinate);

    const rows = db
      .query<{ record: string }, []>(inventoryQuery(["source", "code", "lat"], ["vin", "lng"]))
      .all();

    expect(rows[0]?.record).toBe('{"table":"yard","row":{"source":"a","code":"b","lat":null}}');

    const encoded = db
      .query<{ decimal: string }, []>("SELECT printf('%!.26g',lng) AS decimal FROM vehicle")
      .get();

    expect(Number(encoded?.decimal)).toBe(coordinate);
    expect(rows[1]?.record).toBe(
      JSON.stringify({ table: "vehicle", row: { vin: "z", lng: encoded?.decimal } }),
    );
  } finally {
    db.close();
  }
});
