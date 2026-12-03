import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { ArmyDaily, armyDatabase } from "./infrastructure/army-workflow.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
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
    yield* Cloudflare.Workers.cron("17 * * * *", () =>
      Effect.gen(function* () {
        const demand = yield* nextArmyDay(Date.now());

        if (!demand) return;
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
      }).pipe(Effect.provide(database), Effect.provide(RuntimeContext.phantom), Effect.orDie),
    ).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive));

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
