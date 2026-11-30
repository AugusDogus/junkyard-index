import { expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { readCursor } from "./turso-cursor.ts";
import { tableQuery } from "./turso-table.ts";

const frames = [
  { baton: null },
  { type: "step_begin", step: 0 },
  { type: "row", row: [{ type: "text", value: "a" }] },
  { type: "step_end", affected_row_count: 0 },
];

const stream = (input: readonly object[]) =>
  new Blob(input.map((frame) => JSON.stringify(frame) + "\n")).stream();

test("a complete read yields rows and an interrupted read cannot produce a manifest", async () => {
  const rows: string[] = [];
  await Effect.runPromise(readCursor(stream(frames), (text) => rows.push(text), "fixture"));
  expect(rows).toEqual(["a"]);
  expect(
    Exit.isFailure(
      await Effect.runPromiseExit(readCursor(stream(frames.slice(0, -1)), () => {}, "fixture")),
    ),
  ).toBe(true);
});

test("uses declared composite primary-key order and quotes database identifiers", () => {
  const sql = tableQuery('odd"name', [
    { name: "second", pk: 2 },
    { name: 'first"key', pk: 1 },
  ]);

  expect(sql).toEndWith('FROM "odd""name" ORDER BY "first""key","second"');
});
