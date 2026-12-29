import { IngestionSource } from "@junkyard-index/inventory/source";
import { Clock, Duration, Effect, Option, Redacted, Result, Schema } from "effect";
import { containerChunkRunner, type ChunkRunnerSendResult } from "./container-client.ts";
import { containerSecretHeader } from "./container-do.ts";
import type { IngestionDay } from "./contracts.ts";
import { isWorkerHttpSource } from "./worker-http-sources.ts";

export const SMOKE_CONTAINER_SLOT = "smoke";
export const DEFAULT_SMOKE_CONTAINER_SOURCE: IngestionSource = "gopullit";
export const DEFAULT_SMOKE_HTTP_SOURCE: IngestionSource = "speedys";
const DEFAULT_SMOKE_CONTAINER_TIMEOUT_MS = 90_000;
const DEFAULT_SMOKE_HTTP_WORKER_TIMEOUT_MS = 30_000;

export const SmokeRequest = Schema.Struct({
  containerSource: Schema.optionalKey(IngestionSource),
  httpSource: Schema.optionalKey(IngestionSource),
});

export const SmokeRequestFromJson = Schema.fromJsonString(SmokeRequest);

interface SmokeRunnerOutcome {
  readonly ok: boolean;
  readonly source: IngestionSource;
  readonly slot?: string;
  readonly status: number;
  readonly elapsedMs: number;
  readonly chunkStatus?: "paused" | "complete" | "failed";
  readonly placement?: string;
  readonly cfRay?: string;
  readonly error?: string;
}

interface IngestionSmokeBody {
  readonly ok: boolean;
  readonly day?: typeof IngestionDay.Type;
  readonly container?: SmokeRunnerOutcome;
  readonly httpWorker?: SmokeRunnerOutcome;
  readonly error?: string;
}

export interface IngestionSmokeHttpResponse {
  readonly status: 200 | 400 | 503;
  readonly body: IngestionSmokeBody;
}

export interface IngestionSmokeDispatch {
  readonly day: typeof IngestionDay.Type;
  readonly containerSecret: Option.Option<Redacted.Redacted<string>>;
  readonly callContainer: (
    slotName: string,
    body: string,
    authorization: string,
  ) => Effect.Effect<{ readonly status: number; readonly text: string }>;
  readonly stopContainer: (slotName: string) => Effect.Effect<void>;
  readonly callHttpWorker: (
    body: string,
    authorization: string,
  ) => Effect.Effect<ChunkRunnerSendResult>;
  readonly containerTimeoutMs?: number;
  readonly httpWorkerTimeoutMs?: number;
}

export function handleIngestionSmokeRequest(
  body: typeof SmokeRequest.Type,
  dispatch: IngestionSmokeDispatch,
): Effect.Effect<IngestionSmokeHttpResponse> {
  return Effect.gen(function* () {
    const containerSource = body.containerSource ?? DEFAULT_SMOKE_CONTAINER_SOURCE;
    const httpSource = body.httpSource ?? DEFAULT_SMOKE_HTTP_SOURCE;

    if (isWorkerHttpSource(containerSource)) {
      return {
        status: 400 as const,
        body: {
          ok: false,
          error: `containerSource "${containerSource}" runs on IngestionHttpRunner, not IngestionContainer.`,
        },
      };
    }

    if (!isWorkerHttpSource(httpSource)) {
      return {
        status: 400 as const,
        body: {
          ok: false,
          error: `httpSource "${httpSource}" requires IngestionContainer, not IngestionHttpRunner.`,
        },
      };
    }

    if (Option.isNone(dispatch.containerSecret)) {
      return {
        status: 503 as const,
        body: {
          ok: false,
          day: dispatch.day,
          error: "INGESTION_CONTAINER_SECRET is not configured.",
        },
      };
    }

    const authorization = containerSecretHeader(dispatch.containerSecret.value);
    const containerTimeoutMs = dispatch.containerTimeoutMs ?? DEFAULT_SMOKE_CONTAINER_TIMEOUT_MS;

    const httpWorkerTimeoutMs =
      dispatch.httpWorkerTimeoutMs ?? DEFAULT_SMOKE_HTTP_WORKER_TIMEOUT_MS;

    const runContainerSmoke = Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      let observedStatus = 503;

      const runner = containerChunkRunner((chunkBody) =>
        dispatch.callContainer(SMOKE_CONTAINER_SLOT, chunkBody, authorization).pipe(
          Effect.tap((response) =>
            Effect.sync(() => {
              observedStatus = response.status;
            }),
          ),
        ),
      );

      const outcome = yield* runner
        .runChunk({
          source: containerSource,
          day: dispatch.day,
          runId: `smoke-container-${dispatch.day}-${startedAt}`,
          smoke: true,
        })
        .pipe(
          Effect.result,
          Effect.timeoutOption(Duration.millis(containerTimeoutMs)),
          Effect.ensuring(dispatch.stopContainer(SMOKE_CONTAINER_SLOT)),
        );

      const elapsedMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);

      if (Option.isNone(outcome)) {
        return {
          ok: false,
          slot: SMOKE_CONTAINER_SLOT,
          source: containerSource,
          status: 504,
          elapsedMs,
          error: `Container DO smoke timed out after ${containerTimeoutMs}ms.`,
        } satisfies SmokeRunnerOutcome;
      }

      if (Result.isFailure(outcome.value)) {
        return {
          ok: false,
          slot: SMOKE_CONTAINER_SLOT,
          source: containerSource,
          status: outcome.value.failure.status ?? observedStatus,
          elapsedMs,
          error: outcome.value.failure.message,
        } satisfies SmokeRunnerOutcome;
      }

      const chunk = outcome.value.success;

      if (chunk.source !== containerSource) {
        return {
          ok: false,
          slot: SMOKE_CONTAINER_SLOT,
          source: containerSource,
          status: 502,
          elapsedMs,
          error: `Container DO smoke returned unexpected source "${chunk.source}".`,
        } satisfies SmokeRunnerOutcome;
      }

      return {
        ok: true,
        slot: SMOKE_CONTAINER_SLOT,
        source: containerSource,
        status: observedStatus,
        elapsedMs,
        chunkStatus: chunk.status,
      } satisfies SmokeRunnerOutcome;
    });

    const runHttpWorkerSmoke = Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      let observedStatus = 503;
      let placement: string | undefined = undefined;
      let cfRay: string | undefined = undefined;

      const runner = containerChunkRunner((chunkBody) =>
        dispatch.callHttpWorker(chunkBody, authorization).pipe(
          Effect.tap((response) =>
            Effect.sync(() => {
              observedStatus = response.status;
              placement = response.placement;
              cfRay = response.cfRay;
            }),
          ),
        ),
      );

      const outcome = yield* runner
        .runChunk({
          source: httpSource,
          day: dispatch.day,
          runId: `smoke-http-${dispatch.day}-${startedAt}`,
          smoke: true,
        })
        .pipe(Effect.result, Effect.timeoutOption(Duration.millis(httpWorkerTimeoutMs)));

      const elapsedMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);

      if (Option.isNone(outcome)) {
        return {
          ok: false,
          source: httpSource,
          status: 504,
          elapsedMs,
          ...(placement !== undefined ? { placement } : undefined),
          ...(cfRay !== undefined ? { cfRay } : undefined),
          error: `HTTP Worker smoke timed out after ${httpWorkerTimeoutMs}ms.`,
        } satisfies SmokeRunnerOutcome;
      }

      if (Result.isFailure(outcome.value)) {
        return {
          ok: false,
          source: httpSource,
          status: outcome.value.failure.status ?? observedStatus,
          elapsedMs,
          ...(placement !== undefined ? { placement } : undefined),
          ...(cfRay !== undefined ? { cfRay } : undefined),
          error: outcome.value.failure.message,
        } satisfies SmokeRunnerOutcome;
      }

      const chunk = outcome.value.success;

      if (chunk.source !== httpSource) {
        return {
          ok: false,
          source: httpSource,
          status: 502,
          elapsedMs,
          ...(placement !== undefined ? { placement } : undefined),
          ...(cfRay !== undefined ? { cfRay } : undefined),
          error: `HTTP Worker smoke returned unexpected source "${chunk.source}".`,
        } satisfies SmokeRunnerOutcome;
      }

      return {
        ok: true,
        source: httpSource,
        status: observedStatus,
        elapsedMs,
        chunkStatus: chunk.status,
        ...(placement !== undefined ? { placement } : undefined),
        ...(cfRay !== undefined ? { cfRay } : undefined),
      } satisfies SmokeRunnerOutcome;
    });

    const [container, httpWorker] = yield* Effect.all([runContainerSmoke, runHttpWorkerSmoke], {
      concurrency: 2,
    });

    const ok = container.ok && httpWorker.ok;

    return {
      status: ok ? (200 as const) : (503 as const),
      body: {
        ok,
        day: dispatch.day,
        container,
        httpWorker,
      },
    };
  });
}
