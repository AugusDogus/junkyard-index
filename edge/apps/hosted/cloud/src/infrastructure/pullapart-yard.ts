import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Schema } from "effect";
import { workflowContext } from "../pullapart/workflow-context.ts";
import { PullapartYardRun, verifyDay, verifyYard } from "../pullapart/workflow-run.ts";
import { runPullapartYard } from "../pullapart/workflow-yard.ts";

export class PullapartYardWorkflow extends Cloudflare.Workflow<PullapartYardWorkflow>()(
  "PullapartYardWorkflow",
  Effect.gen(function* () {
    const context = yield* workflowContext;

    return (input: PullapartYardRun) =>
      Effect.gen(function* () {
        const run = yield* Schema.decodeUnknownEffect(PullapartYardRun, {
          onExcessProperty: "error",
        })(input);

        const event = yield* Cloudflare.Workflows.WorkflowEvent;
        yield* verifyDay(run, context.live, event.timestamp);
        yield* verifyYard(run, event.instanceId);

        return yield* runPullapartYard(run, yield* Cloudflare.Workflows.WorkflowStep, context);
      }).pipe(Effect.orDie);
  }),
) {}
