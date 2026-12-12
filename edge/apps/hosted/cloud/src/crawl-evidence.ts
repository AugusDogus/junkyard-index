import { createHash, timingSafeEqual } from "node:crypto";
import { storeCrawlReport } from "./crawl-report-store.ts";
import * as Cloudflare from "alchemy/Cloudflare";
import { ByteSize, Config, Effect, Option, Redacted, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { decodeReport } from "@junkyard-index/crawl-evidence";

import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class CrawlEvidence extends Cloudflare.Worker<CrawlEvidence, {}>()("CrawlEvidence") {}

const reports = Cloudflare.R2.Bucket("CrawlReports", {});

const secretName = "CRAWL_EVIDENCE_KEY";

const secret = Config.Redacted(secretName).pipe(
  Effect.flatMap(
    Schema.decodeUnknownEffect(
      Schema.Redacted(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
    ),
  ),
);

const sha256 = (text: string) => createHash("sha256").update(text).digest();

const empty = (status: number) => HttpServerResponse.empty({ status });

export default CrawlEvidence.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("CRAWL_EVIDENCE", "crawl-evidence.js", ["crawl-evidence.js.map"])),
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
      workersDev: true,
      env: { [secretName]: yield* secret.pipe(Effect.orDie) },
    };
  }),
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(reports).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        if (new URL(request.originalUrl).pathname !== "/v1/crawl-reports") return empty(404);

        if (request.method !== "POST") return empty(405);

        const key = yield* secret.pipe(Effect.orDie);

        if (
          !timingSafeEqual(
            sha256(request.headers.authorization ?? ""),
            sha256(`Bearer ${Redacted.value(key)}`),
          )
        )
          return empty(401);

        const parsed = yield* request.json.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(128)),
          Effect.flatMap(decodeReport),
          Effect.option,
        );

        if (Option.isNone(parsed)) return empty(400);

        return yield* storeCrawlReport(bucket, parsed.value).pipe(
          Effect.map(empty),
          Effect.catch(() => Effect.succeed(empty(503))),
        );
      }),
    };
  }),
);
