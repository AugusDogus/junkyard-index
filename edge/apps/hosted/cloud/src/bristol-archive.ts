import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { serveBristolArchive } from "./bristol-archive-http.ts";

export class BristolArchive extends Cloudflare.Worker<BristolArchive, {}>()("BristolArchive") {}

const secretName = "BRISTOL_ARCHIVE_ACCESS_KEY";

const secret = Config.Redacted(secretName).pipe(
  Effect.flatMap(
    Schema.decodeUnknownEffect(
      Schema.Redacted(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
    ),
  ),
);

export default BristolArchive.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      ...(yield* workerArtifact("BRISTOL_ARCHIVE", "bristol-archive.js", [
        "bristol-archive.js.map",
      ])),
      name: "junkyard-index-bristol-archive",
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
      workersDev: true,
      observability: {
        enabled: false,
        logs: { enabled: false, invocationLogs: false },
        traces: { enabled: false },
      },
      env: { [secretName]: yield* secret.pipe(Effect.orDie) },
    };
  }),
  Effect.gen(function* () {
    const reports = yield* Cloudflare.R2.Bucket.ref("CrawlReports", {
      stack: "junkyard-index-rewrite",
      stage: "parallel",
    });

    const bucket = yield* Cloudflare.R2.ReadWriteBucket(reports).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    const key = yield* secret.pipe(Effect.orDie);

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        return yield* serveBristolArchive(request, key, bucket).pipe(
          Effect.provide(RuntimeContext.phantom),
        );
      }),
    };
  }),
);
