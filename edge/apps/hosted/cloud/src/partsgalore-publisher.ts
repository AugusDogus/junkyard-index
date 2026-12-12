import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import {
  PartsGaloreDaily,
  partsGaloreDatabase,
  partsGaloreInstanceId,
} from "./infrastructure/partsgalore-workflow.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { partsGaloreEnrollment } from "./partsgalore/day.ts";
import { conflict } from "./publication/source-policy.ts";

export class PartsGalorePublisher extends Cloudflare.Worker<PartsGalorePublisher, {}>()(
  "PartsGalorePublisher",
) {}

export default PartsGalorePublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      name: "junkyard-index-partsgalore-publisher",
      build: workerBuild,
      workersDev: false,
      ...(yield* workerArtifact("PARTSGALORE_PUBLISHER", "partsgalore-publisher.js", [
        "partsgalore-publisher.js.map",
      ])),
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    const daily = yield* PartsGaloreDaily;
    const database = yield* partsGaloreDatabase;

    const schedule = (demand: { day: string; runId: string }) =>
      Effect.gen(function* () {
        const id = partsGaloreInstanceId(demand.day);
        yield* daily.createBatch([
          {
            id,
            params: demand,
            retention: { successRetention: "7 days", errorRetention: "14 days" },
          },
        ]);
        // Batch creation skips an existing ID, including a failed instance.
        const instance = yield* daily.get(id);
        const { status } = yield* instance.status();

        if (!["queued", "running", "waiting", "complete"].includes(status))
          return yield* conflict(
            "Parts Galore publication " +
              id +
              " is " +
              status +
              ". Inspect the existing Workflow and its retained document.",
          );
      });

    // The scheduled incumbent run has a generated ID. A later wake can discover
    // the enrolled row once the original dispatchers are proven drained.
    yield* Cloudflare.Workers.cron("0,5,15,45 7-23 * * *", (event) =>
      Effect.gen(function* () {
        const day = new Date(event.scheduledTime).toISOString().slice(0, 10);

        if (day !== new Date().toISOString().slice(0, 10)) return;
        const row = yield* partsGaloreEnrollment(day);

        if (row) yield* schedule({ day, runId: row.runId });
      }).pipe(
        Effect.provide(database),
        Effect.provide(RuntimeContext.phantom),
        Effect.tapCause((cause) => Effect.logError("Parts Galore daily schedule failed", cause)),
        Effect.orDie,
      ),
    );

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive)),
);
