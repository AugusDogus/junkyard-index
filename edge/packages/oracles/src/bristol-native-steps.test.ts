import { expect, test } from "bun:test";
import { Effect } from "effect";
import { chunkName } from "./bristol-day-evidence.ts";
import { nativeBristolSteps } from "./bristol-native-steps.ts";

const workflow = "wrun_external",
  run = "ingestion-id",
  id = "step_native";

const runs = [{ run: { runId: run, workflow } }],
  windows = [{ run, id }];

const chunk = { runId: workflow, stepId: id, stepName: chunkName, status: "completed", attempt: 1 };

test("joins the independently read SDK step and attempt to the Turso ingestion run ID", async () => {
  const cursors: (string | null)[] = [];

  const result = await Effect.runPromise(
    nativeBristolSteps(runs, windows, async (scope, cursor) => {
      expect(scope).toBe(workflow);
      cursors.push(cursor);

      return cursor === null
        ? {
            data: [{ ...chunk, stepName: "other step", stepId: "other-id" }],
            hasMore: true,
            cursor: "more",
          }
        : { data: [chunk], hasMore: false };
    }),
  );

  expect(cursors).toEqual([null, "more"]);
  expect(result).toEqual([{ runId: run, stepId: id, attempt: 1 }]);
});

test("rejects retries, missing metadata or event IDs and incomplete pagination", async () => {
  for (const rows of [
    [],
    [{ ...chunk, attempt: 2 }],
    [{ ...chunk, attempt: undefined }],
    [{ ...chunk, runId: run }],
    [{ ...chunk, stepId: "extra" }],
    [chunk, chunk],
    [{ ...chunk, status: "running" }],
    [{ ...chunk, stepName: null }],
  ]) {
    expect(
      await Effect.runPromise(
        Effect.isFailure(
          nativeBristolSteps(runs, windows, async () => ({ data: rows, hasMore: false })),
        ),
      ),
    ).toBe(true);
  }

  expect(
    await Effect.runPromise(
      Effect.isFailure(
        nativeBristolSteps(runs, windows, async () => ({
          data: [],
          hasMore: true,
          cursor: "again",
        })),
      ),
    ),
  ).toBe(true);
});
