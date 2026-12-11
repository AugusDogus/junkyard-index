import { createHash, timingSafeEqual } from "node:crypto";
import { RuntimeContext } from "alchemy";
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

        const report = parsed.value;
        const path = `v1/${report.stack}/${report.source}/${report.id}.json`;
        const body = JSON.stringify(report);
        const digest = sha256(body).toString("hex");

        return yield* Effect.gen(function* () {
          const created = yield* bucket.put(path, body, {
            onlyIf: { etagDoesNotMatch: "*" },
            customMetadata: { digest },
          });

          if (created !== null) return empty(201);

          const prior = yield* bucket.head(path);

          return empty(prior?.customMetadata?.digest === digest ? 204 : 409);
        }).pipe(
          Effect.provide(RuntimeContext.phantom),
          Effect.catch(() => Effect.succeed(empty(503))),
        );
      }),
    };
  }),
);
