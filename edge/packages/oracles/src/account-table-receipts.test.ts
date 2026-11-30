import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import {
  accountTables,
  verifyAccountTables,
  Count,
  SecondTable,
  FirstScan,
} from "./account-table-receipts.ts";

const eligible = [...accountTables.copies, ...accountTables.dependencies];

const rows = eligible.map((table) => ({
  table,
  columns: [{ name: "id", pk: 1 }] as const,
  count: table === "verification" ? 0 : 1,
  sha256: createHash("sha256")
    .update(table === "verification" ? "" : table)
    .digest("hex"),
}));

const first = Schema.decodeUnknownSync(FirstScan)({
  algorithm:
    "sha256 of primary-key-ordered binary SHA-256 row digests over SQLite json_array, explicit blob hex and %!.26g real encoding; keyless tables ordered by all columns",
  tables: rows.map((r) => ({
    ...r,
    order: ['"id"'],
    start: new Date(1).toISOString(),
    finished: new Date(2).toISOString(),
  })),
});

const second = rows.map((r) => ({ ...r, startedAt: 3, finishedAt: 4 }));

test("requires both complete account and alert dependency scans, including empty tables", async () => {
  const check = (records: readonly (typeof SecondTable.Type)[]) =>
    Effect.runPromise(verifyAccountTables(rows, first, records));

  expect(await check(second)).toHaveLength(16);

  for (const dropped of ["verification", "ingestion_run", "search_notification_delivery"])
    await expect(check(second.filter((r) => r.table !== dropped))).rejects.toThrow(dropped);
  await expect(check([...second, ...second.slice(0, 1)])).rejects.toThrow("Duplicate");
});

test("rejects substituted checksums, copied scan intervals and differing key orders", async () => {
  const check = (records: readonly (typeof SecondTable.Type)[]) =>
    Effect.runPromise(verifyAccountTables(rows, first, records));

  await expect(check(second.map((r) => ({ ...r, sha256: "a".repeat(64) })))).rejects.toThrow(
    "digest",
  );
  await expect(check(second.map((r) => ({ ...r, startedAt: 2 })))).rejects.toThrow("intervals");
  await expect(
    check(second.map((r) => ({ ...r, columns: [{ name: "other_key", pk: 1 }] }))),
  ).rejects.toThrow("ordering");
});

test("rejects fractional counts and malformed checksums at the input boundary", () => {
  expect(Schema.is(Count)({ table: "account", count: 0.5 })).toBe(false);
  expect(Schema.is(SecondTable)({ ...second[0], sha256: "unchecked" })).toBe(false);
});
