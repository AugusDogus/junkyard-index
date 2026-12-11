import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { openSqlite } from "../auth-transfer/sqlite.ts";
import { readOperations } from "./capture.ts";

test("local billing rows require stable, owned operations, including exact expiry milliseconds", async () => {
  using file = openSqlite(":memory:");
  const db = file.db;
  db.exec("CREATE TABLE user(id text PRIMARY KEY); INSERT INTO user VALUES('u')");
  db.exec(await readFile(new URL("./fixtures/legacy.sql", import.meta.url), "utf8"));
  const insert = db.prepare("INSERT INTO billing_operation VALUES ('u',?,?,1234567890123)");

  for (const [state, token] of [
    ["deleting", "fixture"],
    ["checkout_claimed", "fixture"],
    ["checkout_completed_claimed", "fixture"],
  ] as const) {
    insert.run(state, token);
    expect(() => readOperations(db)).toThrow("Settle open and ambiguous operations");
    db.exec("DELETE FROM billing_operation");
  }

  insert.run("checkout_completed", null);
  expect(readOperations(db)).toEqual(['["u","checkout_completed",null,1234567890123]']);
  db.exec("PRAGMA foreign_keys=OFF; DELETE FROM user");
  expect(() => readOperations(db)).toThrow("valid account");
});
