import { Effect } from "effect";
import { chunkName } from "./bristol-day-evidence.ts";
import { CaptureFailed } from "./private-capture.ts";

type Step = {
  runId: string;
  stepId: string;
  stepName?: string | null | undefined;
  status: string;
  attempt?: number | undefined;
};

type Page = { data: readonly Step[]; hasMore: boolean; cursor?: string | null };

type Run = { run: { runId: string; workflow: string | null } };

type Window = { run: string; id: string };

const fail = (message: string) => new CaptureFailed({ message });

// The native workflow ID is only the lookup scope. Blob paths use Turso's
// ingestion run ID, the SDK's actual step ID and its independently read attempt.
export const nativeBristolSteps = Effect.fnUntraced(function* (
  runs: readonly Run[],
  windows: readonly Window[],
  list: (workflow: string, cursor: string | null) => Promise<Page>,
) {
  const result = [];

  for (const { run } of runs) {
    if (!run.workflow) return yield* fail("Bristol ingestion run has no native workflow ID.");
    const workflow = run.workflow;
    const wanted = new Set(windows.flatMap((w) => (w.run === run.runId ? [w.id] : [])));

    const ids = new Set<string>(),
      cursors = new Set<string>();

    let cursor: string | null = null;

    do {
      const page = yield* Effect.tryPromise({
        try: () => list(workflow, cursor),
        catch: () => fail("Could not read Bristol native step metadata."),
      });

      if (page.data.length > 100) return yield* fail("Oversized Bristol native step page.");

      for (const step of page.data) {
        if (
          step.runId !== workflow ||
          !step.stepId ||
          !step.stepName ||
          ids.has(step.stepId) ||
          ids.size >= 10000
        )
          return yield* fail(
            "Bristol native step metadata is incomplete, duplicated or belongs to another workflow.",
          );
        ids.add(step.stepId);

        if (step.stepName !== chunkName) continue;

        if (!wanted.delete(step.stepId) || step.status !== "completed" || step.attempt !== 1)
          return yield* fail(
            "Bristol native source step disagrees with the independently paged event history.",
          );
        result.push({ runId: run.runId, stepId: step.stepId, attempt: step.attempt });
      }

      if (!page.hasMore) break;

      if (!page.cursor || !page.data.length || cursors.has(page.cursor) || cursors.size >= 99)
        return yield* fail("Cannot complete Bristol native step pagination.");
      cursor = page.cursor;
      cursors.add(cursor);
    } while (cursor);

    if (wanted.size)
      return yield* fail("A native Bristol workflow chunk is missing its step metadata.");
  }

  if (result.length !== windows.length)
    return yield* fail("Bristol native step roster includes a foreign ingestion run.");

  return result;
});
