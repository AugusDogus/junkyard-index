import { expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { readCursor } from "./turso-cursor.ts";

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
