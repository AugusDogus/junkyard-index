import { IngestionSource } from "@junkyard-index/inventory/source";
import type { BuyerAccess, SearchSpec } from "@junkyard-index/search";
import type { AlertRequest } from "@junkyard-index/search/alert-match";
import { Config, Effect, Redacted, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";

const Result = Schema.Struct({
  nbHits: Schema.Int,
  hits: Schema.Array(Schema.Struct({ objectID: Schema.NonEmptyString, source: IngestionSource })),
});

type OracleBody = SearchSpec | { access: BuyerAccess; spec: SearchSpec } | typeof AlertRequest.Type;

export const candidateRequest = Effect.gen(function* () {
  const origin = yield* Config.String("CANDIDATE_SEARCH_ORIGIN");

  // The bearer credential belongs only to this project-owned workers.dev deployment.
  if (
    !/^https:\/\/junkyard-index-rewrite-api-(?:parallel|production)-[a-z0-9]+\.augusdogus\.workers\.dev$/u.test(
      origin,
    )
  )
    return yield* new CaptureFailed({
      message: "Set CANDIDATE_SEARCH_ORIGIN to the private parallel API origin printed by Alchemy.",
    });
  const key = yield* Config.Redacted("PARALLEL_ORACLE_KEY");

  return (
    path: "/internal/search" | "/internal/buyer-search" | "/internal/alert-match",
    body: OracleBody,
  ) =>
    Effect.gen(function* () {
      const started = performance.now();

      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetch(new URL(path, origin), {
            method: "POST",
            signal,
            redirect: "error",
            headers: {
              authorization: "Bearer " + Redacted.value(key),
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }),
        catch: () =>
          new CaptureFailed({ message: "Could not reach the private candidate Worker." }),
      });

      if (!response.ok)
        return yield* new CaptureFailed({
          message: `Private candidate search returned HTTP ${response.status}. Check Worker and Hyperdrive readiness.`,
        });

      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: () =>
          new CaptureFailed({ message: "The candidate search response was interrupted." }),
      });

      return { text, elapsedMs: Math.round(performance.now() - started) };
    });
});

export const candidateSearch = Effect.gen(function* () {
  const post = yield* candidateRequest;

  return (spec: SearchSpec, access?: BuyerAccess) =>
    Effect.gen(function* () {
      const { text, elapsedMs } = yield* post(
        access ? "/internal/buyer-search" : "/internal/search",
        access ? { access, spec } : spec,
      );

      const result = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Result))(text).pipe(
        Effect.mapError(
          () => new CaptureFailed({ message: "The Worker returned an invalid search response." }),
        ),
      );

      return { ...result, elapsedMs };
    });
});
