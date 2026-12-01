import * as Cloudflare from "alchemy/Cloudflare";
import * as Command from "alchemy/Command";
import { RuntimeContext } from "alchemy";
import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import {
  StrickerResult,
  StrickerInvocation,
  strickerInstanceId,
  strickerWorkflowName,
} from "../stricker-canary-contract.ts";

class StrickerImage extends Cloudflare.Container<StrickerImage>()(
  "StrickerImage",
  Effect.gen(function* () {
    const build = yield* Command.Build("StrickerImageContext", {
      cwd: "../../..",
      command: "cd packages/crawlers && bash canary/build.sh",
      outdir: "packages/crawlers/dist/stricker-canary",
    });

    return {
      context: build.outdir,
      instanceType: "basic" as const,
      instances: 0,
      maxInstances: 1,
      schedulingPolicy: "default" as const,
    };
  }),
) {}

class StrickerSlot extends Cloudflare.DurableObject<StrickerSlot>()(
  "StrickerSlot",
  Effect.gen(function* () {
    const image = yield* StrickerImage;

    return Effect.succeed({
      verify: () =>
        Effect.gen(function* () {
          yield* image.setInactivityTimeout(120_000);
          const port = yield* image.getTcpPort(8080);

          const reply = yield* port.fetch(
            HttpClientRequest.post("http://stricker.internal/verify"),
          );

          if (reply.status !== 200)
            return yield* Effect.fail(
              new Error("Stricker canary failed with HTTP " + reply.status),
            );

          return yield* Schema.decodeUnknownEffect(StrickerResult)(yield* reply.json, {
            onExcessProperty: "error",
          });
        }).pipe(Effect.timeout("100 seconds"), Effect.ensuring(image.destroy()), Effect.orDie),
    });
  }).pipe(Effect.provide(Cloudflare.Containers.layer(StrickerImage, { enableInternet: false }))),
) {}

export class StrickerCanaryRun extends Cloudflare.Workflow<StrickerCanaryRun>()(
  "StrickerCanaryRun",
  { workflowName: strickerWorkflowName },
  Effect.gen(function* () {
    const slots = yield* StrickerSlot;

    return (raw: typeof StrickerInvocation.Type) =>
      Effect.gen(function* () {
        yield* Schema.decodeUnknownEffect(StrickerInvocation)(raw, { onExcessProperty: "error" });
        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== strickerInstanceId)
          return yield* Effect.die(new Error("Unexpected Stricker canary workflow instance."));
        const step = yield* Cloudflare.Workflows.WorkflowStep;

        return yield* step.do({
          name: "verify-fixed-synthetic-roster",
          retries: { limit: 0, delay: "1 second" },
          timeout: "2 minutes",
          effect: slots
            .getByName(strickerInstanceId)
            .verify()
            .pipe(Effect.provide(RuntimeContext.phantom)),
        });
      }).pipe(Effect.orDie);
  }),
) {}
