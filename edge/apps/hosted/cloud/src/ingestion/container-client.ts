import { Effect, Redacted, Schema } from "effect";
import { ChunkRequest, ChunkResponse } from "./contracts.ts";

class ChunkRunnerError extends Schema.TaggedError<ChunkRunnerError>()("ChunkRunnerError", {
  message: Schema.String,
  transient: Schema.Boolean,
}) {}

export interface ChunkRunner {
  readonly runChunk: (request: ChunkRequest) => Effect.Effect<ChunkResponse, ChunkRunnerError>;
}

const isChunkResponse = Schema.is(ChunkResponse);

function decodeChunkResponse(
  status: number,
  text: string,
): Effect.Effect<ChunkResponse, ChunkRunnerError> {
  if (status < 200 || status >= 300)
    return Effect.fail(
      new ChunkRunnerError({
        message: `Container returned HTTP ${status}: ${text.slice(0, 300)}`,
        transient: status >= 500 || status === 429,
      }),
    );

  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    return Effect.fail(
      new ChunkRunnerError({
        message: `Invalid chunk response contract: ${String(cause)}`,
        transient: false,
      }),
    );
  }

  // Fast-path in-place validation avoids cloning large vehicle arrays on Workers.
  if (isChunkResponse(parsed)) return Effect.succeed(parsed);

  return Schema.decodeUnknownEffect(ChunkResponse)(parsed).pipe(
    Effect.mapError(
      (cause) =>
        new ChunkRunnerError({
          message: `Invalid chunk response contract: ${String(cause)}`,
          transient: false,
        }),
    ),
  );
}

export function containerChunkRunner(
  send: (body: string) => Effect.Effect<{ readonly status: number; readonly text: string }>,
): ChunkRunner {
  return {
    runChunk: (request) =>
      send(JSON.stringify(request)).pipe(
        Effect.flatMap(({ status, text }) => decodeChunkResponse(status, text)),
      ),
  };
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

        const text = yield* Effect.tryPromise({
          try: () => response.text(),
          catch: () =>
            new ChunkRunnerError({
              message: `Container returned HTTP ${response.status}.`,
              transient: response.status >= 500 || response.status === 429,
            }),
        });

        return yield* decodeChunkResponse(response.status, text);
      }),
  };
}
