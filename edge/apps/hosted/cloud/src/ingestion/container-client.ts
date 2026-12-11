import { Effect, Redacted, Schema } from "effect";
import { ChunkRequest, ChunkResponse } from "./contracts.ts";

class ChunkRunnerError extends Schema.TaggedError<ChunkRunnerError>()("ChunkRunnerError", {
  message: Schema.String,
  transient: Schema.Boolean,
}) {}

export interface ChunkRunner {
  readonly runChunk: (request: ChunkRequest) => Effect.Effect<ChunkResponse, ChunkRunnerError>;
}

export function httpChunkRunner(baseUrl: string, secret: Redacted.Redacted<string>): ChunkRunner {
  const endpoint = `${baseUrl.replace(/\/+$/u, "")}/crawl/chunk`;

  return {
    runChunk: (request) =>
      Effect.gen(function* () {
        const body = JSON.stringify(request);

        const response = yield* Effect.tryPromise({
          try: () =>
            fetch(endpoint, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${Redacted.value(secret)}`,
              },
              body,
            }),
          catch: (cause) =>
            new ChunkRunnerError({
              message: `Container chunk request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
              transient: true,
            }),
        });

        if (!response.ok) {
          const text = yield* Effect.tryPromise({
            try: () => response.text(),
            catch: () =>
              new ChunkRunnerError({
                message: `Container returned HTTP ${response.status}.`,
                transient: response.status >= 500 || response.status === 429,
              }),
          });

          return yield* new ChunkRunnerError({
            message: `Container returned HTTP ${response.status}: ${text.slice(0, 300)}`,
            transient: response.status >= 500 || response.status === 429,
          });
        }

        const payload = yield* Effect.tryPromise({
          try: () => response.json(),
          catch: (cause) =>
            new ChunkRunnerError({
              message: `Invalid container JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
              transient: true,
            }),
        });

        return yield* Schema.decodeUnknownEffect(ChunkResponse)(payload).pipe(
          Effect.mapError(
            (cause) =>
              new ChunkRunnerError({
                message: `Invalid chunk response contract: ${String(cause)}`,
                transient: false,
              }),
          ),
        );
      }),
  };
}
