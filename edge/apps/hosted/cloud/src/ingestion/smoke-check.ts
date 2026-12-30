import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Clock, Duration, Effect, Option, Redacted, Ref, Result } from "effect";
import { containerChunkRunner, type ChunkRunnerSendResult } from "./container-client.ts";
import { containerSecretHeader } from "./container-do.ts";
import type { IngestionDay } from "./contracts.ts";
import { type AskSaveWorker, checkSaveWorker } from "./remote-save.ts";

export const SMOKE_CONTAINER_SLOT = "smoke";
export const SMOKE_CONTAINER_SOURCE: IngestionSource = "gopullit";
export const SMOKE_HTTP_SOURCE: IngestionSource = "speedys";

export interface IngestionSmokeDispatch {
  readonly day: typeof IngestionDay.Type;
  readonly containerSecret: Option.Option<Redacted.Redacted<string>>;
  readonly callContainer: (
    slot: string,
    body: string,
    auth: string,
  ) => Effect.Effect<{ readonly status: number; readonly text: string }>;
  readonly stopContainer: (slot: string) => Effect.Effect<void>;
  readonly callHttpWorker: (body: string, auth: string) => Effect.Effect<ChunkRunnerSendResult>;
  readonly askSaveWorker: AskSaveWorker;
}

export function handleIngestionSmokeRequest(d: IngestionSmokeDispatch) {
  return Effect.gen(function* () {
    if (Option.isNone(d.containerSecret)) {
      return {
        status: 503 as const,
        body: { ok: false, day: d.day, error: "INGESTION_CONTAINER_SECRET is unset." },
      };
    }

    const auth = containerSecretHeader(d.containerSecret.value);

    const runOne = (
      label: string,
      source: IngestionSource,
      timeoutMs: number,
      send: (body: string) => Effect.Effect<ChunkRunnerSendResult>,
      slot?: string,
      onEnsure?: Effect.Effect<void>,
    ) =>
      Effect.gen(function* () {
        const startedAt = yield* Clock.currentTimeMillis;
        const ref = yield* Ref.make<ChunkRunnerSendResult | null>(null);

        const runner = containerChunkRunner((b) =>
          send(b).pipe(Effect.tap((r) => Ref.set(ref, r))),
        );

        const req = {
          source,
          day: d.day,
          runId: `${slot ? "smoke-container" : "smoke-http"}-${d.day}-${startedAt}`,
          smoke: true,
        };

        const run = runner
          .runChunk(req)
          .pipe(Effect.result, Effect.timeoutOption(Duration.millis(timeoutMs)));

        const timed = yield* onEnsure ? run.pipe(Effect.ensuring(onEnsure)) : run;
        const seen = yield* Ref.get(ref);
        const status = seen?.status ?? 503;

        const meta = {
          source,
          elapsedMs: Math.max(0, (yield* Clock.currentTimeMillis) - startedAt),
          ...(slot !== undefined ? { slot } : undefined),
          ...(seen?.placement !== undefined ? { placement: seen.placement } : undefined),
          ...(seen?.cfRay !== undefined ? { cfRay: seen.cfRay } : undefined),
        };

        const fail = (code: number, error: string) => ({
          ok: false as const,
          ...meta,
          status: code,
          error,
        });

        if (Option.isNone(timed)) return fail(504, `${label} smoke timed out.`);

        if (Result.isFailure(timed.value)) {
          return fail(timed.value.failure.status ?? status, timed.value.failure.message);
        }

        const c = timed.value.success;

        if (c.source !== source || c.status !== "paused" || c.pagesProcessed !== 0) {
          return fail(
            502,
            `${label} smoke invalid chunk (${c.source}/${c.status}/${c.pagesProcessed}).`,
          );
        }

        return { ok: true as const, ...meta, status, chunkStatus: c.status };
      });

    const [container, httpWorker, saveWorker] = yield* Effect.all(
      [
        runOne(
          "Container DO",
          SMOKE_CONTAINER_SOURCE,
          90_000,
          (b) => d.callContainer(SMOKE_CONTAINER_SLOT, b, auth),
          SMOKE_CONTAINER_SLOT,
          d.stopContainer(SMOKE_CONTAINER_SLOT),
        ),
        runOne("HTTP Worker", SMOKE_HTTP_SOURCE, 30_000, (b) => d.callHttpWorker(b, auth)),
        checkSaveWorker(d.askSaveWorker, d.day),
      ],
      { concurrency: 3 },
    );

    const ok = container.ok && httpWorker.ok && saveWorker.ok;

    return {
      status: ok ? (200 as const) : (503 as const),
      body: { ok, day: d.day, container, httpWorker, saveWorker },
    };
  });
}
