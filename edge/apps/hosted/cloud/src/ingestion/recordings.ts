import { RuntimeContext } from "alchemy";
import { activeIngestionSources, type IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Effect, type Stream } from "effect";

export const MAX_RECORDING_UPLOAD_BYTES = 16 * 1024 * 1024;

const RECORDING_CHUNK_KEY_RE =
  /^recordings\/v1\/\d{4}-\d{2}-\d{2}\/[a-z0-9-]+\/[A-Za-z0-9._-]+\/chunk-\d+\.rec$/u;

export function buildRecordingChunkKey(meta: {
  readonly day: string;
  readonly source: IngestionSource;
  readonly runId: string;
  readonly chunkSeq: number;
}): string {
  const safeRun = meta.runId.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 128) || "run";
  const normalizedSeq = Number.isFinite(meta.chunkSeq) ? Math.max(1, Math.floor(meta.chunkSeq)) : 1;
  const seq = String(normalizedSeq).padStart(4, "0");

  return `recordings/v1/${meta.day}/${meta.source}/${safeRun}/chunk-${seq}.rec`;
}

export function parseRecordingSources(raw: string | undefined): ReadonlySet<IngestionSource> {
  const trimmed = raw?.trim();

  if (!trimmed) return new Set();

  if (trimmed === "*" || trimmed.toLowerCase() === "all") return new Set(activeIngestionSources);

  const out = new Set<IngestionSource>();

  for (const part of trimmed.split(",")) {
    const matched = activeIngestionSources.find((source) => source === part.trim());

    if (matched) out.add(matched);
  }

  return out;
}

export function parseRecordingUploadPath(pathname: string): string | null {
  const prefix = "/internal/recordings/";

  if (!pathname.startsWith(prefix)) return null;

  const key = pathname.slice(prefix.length);

  return RECORDING_CHUNK_KEY_RE.test(key) ? key : null;
}

export interface StreamingRecordingBucket {
  readonly put: <Err = never>(
    key: string,
    value: Stream.Stream<Uint8Array, Err>,
    options: {
      readonly contentLength: number;
      readonly httpMetadata?: { readonly contentType?: string };
    },
  ) => Effect.Effect<unknown, unknown, RuntimeContext>;
}

export function handleRecordingUploadRequest<Err>(params: {
  readonly authorized: boolean;
  readonly pathname: string;
  readonly contentLengthHeader: string | undefined;
  readonly stream: Stream.Stream<Uint8Array, Err>;
  readonly bucket: StreamingRecordingBucket;
}): Effect.Effect<{
  readonly status: 204 | 400 | 401 | 411 | 413 | 500;
  readonly body?: { readonly error: string };
}> {
  if (!params.authorized) return Effect.succeed({ status: 401 as const });

  const key = parseRecordingUploadPath(params.pathname);

  if (key === null)
    return Effect.succeed({ status: 400 as const, body: { error: "Invalid recording key." } });

  const rawLen = params.contentLengthHeader?.trim();

  if (!rawLen)
    return Effect.succeed({ status: 411 as const, body: { error: "Content-Length required." } });

  const bytes = /^\d+$/u.test(rawLen) ? Number(rawLen) : Number.NaN;

  if (!Number.isSafeInteger(bytes) || bytes <= 0)
    return Effect.succeed({ status: 400 as const, body: { error: "Invalid Content-Length." } });

  if (bytes > MAX_RECORDING_UPLOAD_BYTES)
    return Effect.succeed({ status: 413 as const, body: { error: "Recording exceeds 16 MiB." } });

  return params.bucket
    .put(key, params.stream, {
      contentLength: bytes,
      httpMetadata: { contentType: "application/octet-stream" },
    })
    .pipe(
      Effect.provide(RuntimeContext.phantom),
      Effect.as({ status: 204 as const }),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Failed to store recording chunk in R2", {
              key,
              cause: Cause.pretty(cause).slice(0, 300),
            }).pipe(Effect.as({ status: 500 as const, body: { error: "R2 upload failed." } })),
      ),
    );
}
