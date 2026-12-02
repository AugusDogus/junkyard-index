import { Effect } from "effect";
import type { WorkflowContext } from "./workflow-context.ts";
import type { YardResult } from "./workflow-fanout.ts";
import { preparePullapartPublication, publishPullapart, stagePullapartYard } from "./publish.ts";
import { PullapartYardArtifact } from "./publication-manifest.ts";
import type { PullapartRun } from "./workflow-run.ts";
import { checkpoint, type PullapartStep } from "./workflow-steps.ts";
import { artifactKey } from "./workflow-yard.ts";

// Only the live Workflow provides the production database. A replay rehearsal can
// exercise this same path with its disposable database layer.
export function publishWorkflow(
  run: PullapartRun,
  manifest: readonly YardResult[],
  step: PullapartStep,
  context: Pick<WorkflowContext, "store" | "database">,
) {
  return Effect.gen(function* () {
    const load = (entry: YardResult) =>
      context.store.get(
        artifactKey(run.runId, entry.locationId),
        PullapartYardArtifact,
        entry.digest,
      );

    const opened = yield* checkpoint(
      step,
      "open-publication",
      preparePullapartPublication(run, manifest, load).pipe(Effect.provide(context.database)),
    );

    for (const entry of manifest) {
      yield* checkpoint(
        step,
        "stage-publication-" + entry.locationId,
        Effect.gen(function* () {
          const artifact = yield* load(entry);
          yield* stagePullapartYard(opened, artifact.yard, artifact.closure);
        }).pipe(Effect.provide(context.database)),
      );
    }

    return yield* checkpoint(
      step,
      "publish-source",
      publishPullapart(opened).pipe(Effect.provide(context.database)),
    );
  });
}
