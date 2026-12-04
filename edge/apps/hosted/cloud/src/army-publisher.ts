import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { ArmyDaily, armyDatabase, armyReceipts } from "./infrastructure/army-workflow.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { nativeBucketReader } from "./native-archive/bucket.ts";
import {
  type ArmyAcquisitionDemand,
  armyAttemptId,
  ownsArmyDay,
} from "./single-catalog/army-document.ts";
import { conflict } from "./publication/source-policy.ts";
import { armyInstanceId, nextArmyDay } from "./single-catalog/army-publication.ts";

export class ArmyPublisher extends Cloudflare.Worker<ArmyPublisher, {}>()("ArmyPublisher") {}

export default ArmyPublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      name: "junkyard-index-army-publisher",
      build: workerBuild,
      workersDev: false,
      ...(yield* workerArtifact("ARMY_PUBLISHER", "army-publisher.js", ["army-publisher.js.map"])),
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    const daily = yield* ArmyDaily;
    const database = yield* armyDatabase;

    const bucket = yield* Cloudflare.R2.ReadBucket(yield* armyReceipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const schedule = (demand: ArmyAcquisitionDemand) =>
      Effect.gen(function* () {
        const id = armyInstanceId(demand.day);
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
            "Army publication " +
              id +
              " is " +
              status +
              ". Inspect the existing Workflow and its retained document.",
          );
      });

    // Both ownership checks use the same Workflow and admission ID for the UTC day.
    for (const expression of ["0 7 * * *", "5 7 * * *"]) {
      yield* Cloudflare.Workers.cron(expression, (event) =>
        Effect.gen(function* () {
          const day = new Date(event.scheduledTime).toISOString().slice(0, 10);

          if (day !== new Date().toISOString().slice(0, 10)) return;

          if (yield* ownsArmyDay(day, nativeBucketReader(bucket), "cron"))
            yield* schedule({ day, runId: armyAttemptId(day) });
        }).pipe(
          Effect.tapCause((cause) => Effect.logError("Army daily schedule failed", cause)),
          Effect.orDie,
        ),
      );
    }

    yield* Cloudflare.Workers.cron("17 * * * *", () =>
      Effect.gen(function* () {
        const demand = yield* nextArmyDay(Date.now());

        if (demand) yield* schedule(demand);
      }).pipe(
        Effect.provide(database),
        Effect.provide(RuntimeContext.phantom),
        Effect.tapCause((cause) => Effect.logError("Army publication discovery failed", cause)),
        Effect.orDie,
      ),
    );

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive)),
);
