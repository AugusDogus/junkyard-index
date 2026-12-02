import { SqlClient } from "effect/sql";
import { workflowError } from "./workflow-run.ts";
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
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const bound =
              yield* sql`SELECT 1 FROM crawl_budget.pullapart_day WHERE day=${run.day}::date
            AND mode='paired' AND worker_run=${run.workerRunId ?? null}::uuid AND ordinary_run IS NOT NULL AND (sealed_at IS NOT NULL OR (clock_timestamp() AT TIME ZONE 'UTC')::date=day) FOR UPDATE`;

            if (!bound.length)
              return yield* workflowError(
                "Pull-A-Part publication is fenced or its acquisition day has expired.",
              );

            const open =
              yield* sql`SELECT 1 FROM crawl_budget.pullapart_slot WHERE day=${run.day}::date AND accepted IS DISTINCT FROM TRUE LIMIT 1`;

            if (open.length)
              return yield* workflowError(
                "Pull-A-Part has unresolved joint demands. Preserve the previous publication.",
              );
            const receipt = yield* publishPullapart(opened);
            yield* sql`UPDATE crawl_budget.pullapart_day SET sealed_at=coalesce(sealed_at,clock_timestamp()) WHERE day=${run.day}::date`;

            return receipt;
          }),
        );
      }).pipe(Effect.provide(context.database)),
    );
  });
}
