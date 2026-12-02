import { pullapartRequest } from "@junkyard-index/crawlers/pullapart-request";
import { sealedRead } from "../pullapart/workflow-make.ts";
import { requestHash } from "../pullapart/receipt.ts";
import { pullapartLocations } from "@junkyard-index/crawlers/pullapart-crawl";
import * as Cloudflare from "alchemy/Cloudflare";
import { Clock, Effect, Schema } from "effect";
import { PullapartYardWorkflow } from "./pullapart-yard.ts";
import { workflowContext } from "../pullapart/workflow-context.ts";
import { ensureInstance, fanoutYards, observeYard } from "../pullapart/workflow-fanout.ts";
import { previousSourceYardCounts } from "../publication/source.ts";
import { checkPullapartRoutes } from "../pullapart/workflow-readiness.ts";
import { publishWorkflow } from "../pullapart/workflow-publication.ts";
import { pullapartYardIds } from "../pullapart/workflow-roster.ts";
import {
  dayId,
  PullapartDay,
  verifyDay,
  workflowError,
  yardId,
} from "../pullapart/workflow-run.ts";
import { checkpoint } from "../pullapart/workflow-steps.ts";
import { runPrefix } from "../pullapart/workflow-yard.ts";

const sourceStart = Schema.Struct({
  day: Schema.String,
  startedAt: Schema.Natural,
  rosterDigest: Schema.String,
});

export class PullapartDaily extends Cloudflare.Workflow<PullapartDaily>()(
  "PullapartDaily",
  Effect.gen(function* () {
    const context = yield* workflowContext;
    const yards = yield* PullapartYardWorkflow;

    const status = (id: string) =>
      yards.get(id).pipe(Effect.flatMap((instance) => instance.status()));

    return (input: PullapartDay) =>
      Effect.gen(function* () {
        const day = yield* Schema.decodeUnknownEffect(PullapartDay, { onExcessProperty: "error" })(
          input,
        );

        const event = yield* Cloudflare.Workflows.WorkflowEvent;
        const step = yield* Cloudflare.Workflows.WorkflowStep;
        const runId = dayId(day);
        yield* verifyDay(day, context.live, event.timestamp);

        if (event.instanceId !== runId)
          return yield* workflowError(
            "Pull-A-Part source Workflow ID must match its UTC day and dispatch mode.",
          );

        const workerRunId =
          day.mode === "live"
            ? yield* checkpoint(
                step,
                "shared-route-coverage",
                Effect.gen(function* () {
                  const previous = yield* previousSourceYardCounts("pullapart");
                  const codes = new Set(previous.map((yard) => yard.code));

                  if (
                    codes.size !== pullapartYardIds.length ||
                    pullapartYardIds.some((id) => !codes.has(String(id)))
                  )
                    return yield* workflowError(
                      "Pull-A-Part requires an accepted source baseline covering all 35 verified yards.",
                    );

                  return yield* checkPullapartRoutes(day.day);
                }).pipe(Effect.provide(context.database)),
              )
            : undefined;

        const enrolled = workerRunId ? { ...day, workerRunId } : day;

        const directory = pullapartRequest.locations();
        const seal = yield* context.acquire(step, enrolled)(directory);

        const read = sealedRead(
          day.day,
          context.archive(enrolled),
          new Map([[requestHash(day.day, directory), seal]]),
        );

        const prefix = runPrefix(runId);

        const rosterDigest = yield* checkpoint(
          step,
          "seal-roster",
          pullapartLocations(read, pullapartYardIds).pipe(
            Effect.flatMap((locations) =>
              context.store.put(prefix + "/roster.json", JSON.stringify(locations)),
            ),
          ),
        );

        const run = yield* checkpoint(
          step,
          "seal-run",
          Effect.gen(function* () {
            const key = "inputs/pullapart/" + day.day + "/start.json";

            if (day.mode === "live")
              yield* context.store.put(
                key,
                JSON.stringify({
                  day: day.day,
                  startedAt: event.timestamp.getTime(),
                  rosterDigest,
                }),
              );
            const start = yield* context.store.get(key, sourceStart);

            if (
              start.day !== day.day ||
              new Date(start.startedAt).toISOString().slice(0, 10) !== day.day ||
              start.rosterDigest !== rosterDigest
            )
              return yield* workflowError(
                "Pull-A-Part start receipt differs from the source day or directory.",
              );
            const run = { ...enrolled, runId, startedAt: start.startedAt, rosterDigest };
            yield* context.store.put(prefix + "/run.json", JSON.stringify(run));

            return run;
          }),
        );

        const deadline =
          day.mode === "live"
            ? Date.parse(day.day + "T00:00:00Z") + 86_400_000
            : event.timestamp.getTime() + 86_400_000;

        const closed = yield* fanoutYards({
          start: (locationId) => {
            const id = yardId(run, locationId);

            return checkpoint(
              step,
              "start-yard-" + locationId,
              ensureInstance(
                id,
                yards.create({ id, params: { ...run, locationId } }).pipe(Effect.asVoid),
                status,
              ),
            );
          },
          poll: (ordinal, ids) =>
            checkpoint(
              step,
              "check-yards-" + ordinal,
              Effect.gen(function* () {
                const observations = yield* Effect.forEach(ids, (id) =>
                  observeYard(run, id, status),
                );

                return { observations, now: yield* Clock.currentTimeMillis };
              }),
            ),
          wait: (ordinal, now) =>
            now >= deadline
              ? Effect.fail(
                  workflowError(
                    "Pull-A-Part source window ended with unfinished yard Workflows. Preserve its previous inventory.",
                  ),
                )
              : step.sleepUntil("await-yards-" + ordinal, Math.min(deadline, now + 30_000)),
        });

        const digest = yield* checkpoint(
          step,
          "seal-source",
          context.store.put(prefix + "/manifest.json", JSON.stringify(closed)),
        );

        if (day.mode === "live") yield* publishWorkflow(run, closed, step, context);

        return {
          runId,
          rosterDigest,
          manifestDigest: digest,
          yards: closed.length,
          published: day.mode === "live",
        };
      }).pipe(Effect.orDie);
  }),
) {}
