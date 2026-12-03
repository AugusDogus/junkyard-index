import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Clock, Config, Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { connectRequestDatabase } from "./infrastructure/database.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";
import { readIncumbentSourcePause } from "./source-pause-upstream.ts";
import { storeSourcePause } from "./source-pause.ts";

const enabled = Config.Boolean("SOURCE_PAUSE_MIRROR_ENABLED").pipe(Config.withDefault(false));
const mode = Config.schema(Schema.Literals(["incumbent", "disabled"]), "SOURCE_PAUSE_MIRROR_MODE");
const cron = "*/5 * * * *";
const shared = { stack: "junkyard-index-rewrite", stage: "parallel" };

export class SourcePauseMirror extends Cloudflare.Worker<SourcePauseMirror, {}>()(
  "SourcePauseMirror",
) {}

export default SourcePauseMirror.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    const env = (yield* enabled)
      ? {
          SOURCE_PAUSE_MIRROR_MODE: "incumbent",
          SOURCE_PAUSE_TURSO_URL: yield* Config.String("SOURCE_PAUSE_TURSO_URL"),
          SOURCE_PAUSE_TURSO_TOKEN: yield* Config.Redacted("SOURCE_PAUSE_TURSO_TOKEN"),
          SOURCE_PAUSE_VERCEL_PROJECT_ID: yield* Config.String("SOURCE_PAUSE_VERCEL_PROJECT_ID"),
          SOURCE_PAUSE_VERCEL_SDK_KEY: yield* Config.Redacted("SOURCE_PAUSE_VERCEL_SDK_KEY"),
        }
      : { SOURCE_PAUSE_MIRROR_MODE: "disabled" };

    return {
      name: "junkyard-index-source-pause-mirror",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("SOURCE_PAUSE_MIRROR", "source-pause-mirror.js")),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
      env,
    };
  }),
  Effect.gen(function* () {
    const active = globalThis.__ALCHEMY_RUNTIME__ ? (yield* mode) === "incumbent" : yield* enabled;

    if (active) {
      const database = yield* connectRequestDatabase(
        yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", shared),
      );

      yield* Cloudflare.Workers.cron(cron, () =>
        Effect.gen(function* () {
          const capture = yield* readIncumbentSourcePause;
          const now = yield* Clock.currentTimeMillis;
          const outcome = yield* storeSourcePause(now, capture);

          yield* Effect.logInfo("Source pause refresh", {
            capturedAt: capture.capturedAt,
            outcome,
          });
        }).pipe(
          Effect.provide(database),
          Effect.provide(RuntimeContext.phantom),
          Effect.tapError((error) =>
            Effect.logWarning("Source pause refresh held", {
              reason: error._tag,
              upstream: "upstream" in error ? error.upstream : undefined,
            }),
          ),
          Effect.mapError(
            () =>
              "Could not refresh source pause controls. Check upstream read access and Postgres.",
          ),
          Effect.orDie,
        ),
      );
    }

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive)),
);
