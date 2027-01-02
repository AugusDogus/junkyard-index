import { randomBytes } from "node:crypto";
import type { LimitOverrideError } from "@junkyard-index/crawlers/engine/limits";
import type { EnginePhotoMirror } from "@junkyard-index/crawlers/engine/photo-mirror";
import {
  PartStoreError,
  type EngineCursorEnvelope,
  type RunKeyScope,
} from "@junkyard-index/crawlers/engine/progress";
import type {
  IngestionDay as EngineIngestionDay,
  PriorRunSnapshot,
  TransportKind,
} from "@junkyard-index/crawlers/engine/public";
import {
  TransportFailure,
  createHttpTransportAdapter,
  type FetchLike,
  type TransportAdapter,
  type TransportRegistry,
} from "@junkyard-index/crawlers/engine/transport";
import {
  createCurlTransportAdapter,
  type CurlTransportOptions,
} from "@junkyard-index/crawlers/engine/transport-curl";
import { AUTORECYCLER_SOURCE } from "@junkyard-index/crawlers/sources/autorecycler";
import { HOLLANDERSTORES_SOURCE } from "@junkyard-index/crawlers/sources/hollanderstores";
import { PULLAPART_SOURCE } from "@junkyard-index/crawlers/sources/pullapart";
import { PYP_SOURCE } from "@junkyard-index/crawlers/sources/pyp";
import { ROW52_SOURCE } from "@junkyard-index/crawlers/sources/row52";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Clock, Effect, Exit, Match, Option, Predicate, Result, Schema } from "effect";
import { isSafeR2Key } from "./autonomous-coordinator.ts";
import { ChunkRunnerError } from "./container-client.ts";
import { IngestionDay, type ChunkResponse } from "./contracts.ts";
import {
  decodeEngineHostCursor,
  enginePartsPrefixForRun,
  isCorruptOrMissingPartStoreError,
  isResumableEngineEnvelope,
  registerEngineSource,
  toEngineCursorEnvelope,
  toEnginePartR2Key,
  translateEngineChunkOutcome,
  type CleanupableEnginePartStore,
  type RegisteredEngineSource,
} from "./engine-host-helpers.ts";
import {
  createHostEnginePhotoMirror,
  validateHostEnginePhotoMirrorConfig,
} from "./engine-photo-mirror.ts";
import {
  decodeEnginePriorRunSnapshotBytes,
  PriorRunSnapshotLoadError,
} from "./engine-prior-run.ts";
import {
  createEngineChunkRecorder,
  wrapTransportsWithRecorder,
  type EngineChunkRecordingOptions,
} from "./engine-recordings.ts";
import type { HandoffBucket } from "./handoff-store.ts";

export const CONTAINER_ENGINE_SUPPORTED_SOURCES = [
  "autorecycler",
  "pullapart",
  "row52",
  "hollanderstores",
  "pyp",
] as const satisfies readonly IngestionSource[];

type ContainerEngineSupportedSource = (typeof CONTAINER_ENGINE_SUPPORTED_SOURCES)[number];

const CONTAINER_ENGINE_SOURCE_REGISTRY: Readonly<
  Record<ContainerEngineSupportedSource, RegisteredEngineSource>
> = {
  autorecycler: registerEngineSource(AUTORECYCLER_SOURCE),
  pullapart: registerEngineSource(PULLAPART_SOURCE),
  row52: registerEngineSource(ROW52_SOURCE),
  hollanderstores: registerEngineSource(HOLLANDERSTORES_SOURCE),
  pyp: registerEngineSource(PYP_SOURCE),
};

const MAX_PRIOR_RUN_CACHE_ENTRIES = 2;
const PART_STORE_HTTP_TIMEOUT_MS = 30_000;
const PRIOR_SNAPSHOT_HTTP_TIMEOUT_MS = 60_000;
const RECORDING_HTTP_TIMEOUT_MS = 10_000;
const ENGINE_PARTS_PREFIX = "engine-parts/";

const SESSION_ID_RE = /^[a-zA-Z0-9]{4,32}$/u;
const EXISTING_EVOMI_SESSION_RE = /_session-[a-zA-Z0-9]+/gu;
const URL_CREDENTIALS_RE = /(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/giu;

const TRANSIENT_PROXY_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "EPROTO",
  "ERR_SSL_WRONG_VERSION_NUMBER",
]);

const TRANSIENT_PROXY_MESSAGE_RE =
  /ECONNRESET|EPROTO|ERR_SSL_WRONG_VERSION_NUMBER|wrong[_\s]version[_\s]number|TLS handshake|socket connection was closed|Proxy refused to open a tunnel/iu;

const ContainerEngineRequestSchema = Schema.Struct({
  source: Schema.NonEmptyString,
  day: IngestionDay,
  runId: Schema.NonEmptyString,
  priorSnapshotKey: Schema.optionalKey(Schema.NonEmptyString),
  workerUrl: Schema.optionalKey(Schema.NonEmptyString),
  cursor: Schema.optionalKey(Schema.Unknown),
  maxCarryoverDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  smoke: Schema.optionalKey(Schema.Boolean),
  recording: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.Boolean,
      chunkSeq: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
});

export type ContainerEngineChunkRequest = typeof ContainerEngineRequestSchema.Encoded;

interface ContainerEngineErrorDetail {
  readonly status: 400 | 500 | 503;
  readonly error: string;
}

export type ContainerEngineChunkExecutionResult =
  | { readonly ok: true; readonly response: ChunkResponse }
  | ({ readonly ok: false } & ContainerEngineErrorDetail);

interface BunProxyRequestInit extends RequestInit {
  proxy?: string;
}

function isSupportedContainerEngineSource(value: string): value is ContainerEngineSupportedSource {
  return value in CONTAINER_ENGINE_SOURCE_REGISTRY;
}

function isEvomiProxy(proxyUrl: string): boolean {
  const parsed = URL.parse(proxyUrl.trim());

  if (parsed === null) return false;

  const host = parsed.hostname.toLowerCase();

  return host.endsWith(".evomi.com") || host === "evomi.com";
}

function withStickyProxySession(proxyUrl: string, sessionId: string): string {
  const trimmed = proxyUrl.trim();

  if (!SESSION_ID_RE.test(sessionId) || !isEvomiProxy(trimmed)) return trimmed;

  const parsed = URL.parse(trimmed);

  if (parsed === null) return trimmed;

  let decodedPassword = parsed.password;

  try {
    decodedPassword = decodeURIComponent(parsed.password);
  } catch {
    // Keep raw password if percent-encoding is malformed.
  }

  const basePassword = decodedPassword.replace(EXISTING_EVOMI_SESSION_RE, "");
  parsed.password = `${basePassword}_session-${sessionId}`;

  return parsed.toString();
}

function generateProxySessionId(): string {
  return randomBytes(8).toString("hex").slice(0, 12);
}

function isTransientProxyTunnelError(cause: unknown, depth = 0): boolean {
  if (depth > 4) return false;

  if (
    cause instanceof DOMException &&
    (cause.name === "AbortError" || cause.name === "TimeoutError")
  ) {
    return false;
  }

  if (cause instanceof Error) {
    if ("code" in cause && Predicate.isString(cause.code)) {
      if (TRANSIENT_PROXY_ERROR_CODES.has(cause.code)) return true;
    }

    if (TRANSIENT_PROXY_MESSAGE_RE.test(cause.message)) return true;

    if (cause.cause !== undefined) {
      return isTransientProxyTunnelError(cause.cause, depth + 1);
    }
  }

  return false;
}

function redactProxyCredentials(text: string, proxyUrl?: string): string {
  let out = text;
  const trimmed = proxyUrl?.trim();

  if (trimmed) {
    out = out.replaceAll(trimmed, "[REDACTED_PROXY]");
    const parsed = URL.parse(trimmed);

    if (parsed !== null && (parsed.username || parsed.password)) {
      out = out.replaceAll(`${parsed.username}:${parsed.password}@`, "***:***@");

      if (parsed.password.length >= 4) {
        out = out.replaceAll(parsed.password, "***");
      }

      const baseRaw = parsed.password.replace(EXISTING_EVOMI_SESSION_RE, "");

      if (baseRaw.length >= 4) {
        out = out.replaceAll(baseRaw, "***");
      }
    }
  }

  return out.replace(URL_CREDENTIALS_RE, "$1***:***@");
}

function redactTransportFailure(failure: TransportFailure, proxyUrl?: string): TransportFailure {
  const cleanDetail = redactProxyCredentials(failure.detail, proxyUrl);

  if (cleanDetail === failure.detail) return failure;

  return TransportFailure.$match(failure, {
    HttpError: (err) => TransportFailure.HttpError({ ...err, detail: cleanDetail }),
    RateLimited: (err) => TransportFailure.RateLimited({ ...err, detail: cleanDetail }),
    Challenge: (err) => TransportFailure.Challenge({ ...err, detail: cleanDetail }),
    Timeout: (err) => TransportFailure.Timeout({ ...err, detail: cleanDetail }),
    TruncatedBody: (err) => TransportFailure.TruncatedBody({ ...err, detail: cleanDetail }),
    ChunkWallBudgetExceeded: (err) =>
      TransportFailure.ChunkWallBudgetExceeded({ ...err, detail: cleanDetail }),
    NetworkError: (err) => TransportFailure.NetworkError({ ...err, detail: cleanDetail }),
  });
}

export function createBunProxyTransportAdapter(options: {
  readonly proxyUrl?: string | undefined;
  readonly fetchImpl?: FetchLike | undefined;
}): TransportAdapter {
  const baseFetch = options.fetchImpl ?? globalThis.fetch;
  const rawProxyUrl = options.proxyUrl?.trim();

  let activeProxyUrl = rawProxyUrl
    ? withStickyProxySession(rawProxyUrl, generateProxySessionId())
    : undefined;

  const proxiedFetch: FetchLike = async (input, init) => {
    const proxy = activeProxyUrl;

    if (proxy === undefined) {
      throw new Error("INGESTION_PROXY_URL is not configured for proxy transport.");
    }

    const proxyInit: BunProxyRequestInit = { ...(init ?? {}), proxy };

    try {
      return await baseFetch(input, proxyInit);
    } catch (firstCause) {
      if (!init?.signal?.aborted && isTransientProxyTunnelError(firstCause) && rawProxyUrl) {
        const rotated = withStickyProxySession(rawProxyUrl, generateProxySessionId());
        activeProxyUrl = rotated;
        const rotatedInit: BunProxyRequestInit = { ...(init ?? {}), proxy: rotated };

        return await baseFetch(input, rotatedInit);
      }

      throw firstCause;
    }
  };

  const innerHttp = createHttpTransportAdapter(proxiedFetch);

  return {
    kind: "proxy",
    name: "bun-proxy",
    send: (req) => {
      if (activeProxyUrl === undefined) {
        return Effect.fail(
          TransportFailure.NetworkError({
            url: req.url,
            detail: "INGESTION_PROXY_URL is not configured for proxy transport.",
          }),
        );
      }

      return innerHttp.send(req).pipe(
        Effect.mapError((failure) => {
          const firstPass = redactTransportFailure(failure, activeProxyUrl);

          return redactTransportFailure(firstPass, rawProxyUrl);
        }),
      );
    },
  };
}

function normalizeWorkerOrigin(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  const parsed = URL.parse(trimmed);

  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return null;
  }

  return trimmed;
}

function createHttpEnginePartStore(options: {
  readonly workerOrigin: string;
  readonly secret: string;
  readonly scope: RunKeyScope;
  readonly fetchImpl?: FetchLike | undefined;
}): CleanupableEnginePartStore {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const authHeader = `Bearer ${options.secret}`;
  const written = new Set<string>();
  const touchedInScope = new Set<string>();
  const scopePrefix = enginePartsPrefixForRun(options.scope);

  const endpointFor = (r2Key: string): string =>
    `${options.workerOrigin}/internal/engine-parts/${r2Key}`;

  return {
    putBytes: (key, bytes) => {
      const r2Key = toEnginePartR2Key(options.scope, key);

      if (!r2Key.startsWith(ENGINE_PARTS_PREFIX) || !isSafeR2Key(r2Key)) {
        return Effect.fail(
          new PartStoreError({
            key,
            operation: "ownership",
            message: `Refused to store engine part outside engine-parts/: ${r2Key}`,
          }),
        );
      }

      return Effect.tryPromise({
        try: async (signal) => {
          const timeoutSignal = AbortSignal.timeout(PART_STORE_HTTP_TIMEOUT_MS);
          const combined = AbortSignal.any([signal, timeoutSignal]);

          const res = await fetchImpl(endpointFor(r2Key), {
            method: "PUT",
            headers: {
              authorization: authHeader,
              "content-type": "application/gzip",
              "content-length": String(bytes.byteLength),
            },
            body: new Uint8Array(bytes),
            signal: combined,
          });

          if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
          }

          written.add(r2Key);
        },
        catch: (cause) =>
          new PartStoreError({
            key,
            operation: "put",
            message: `Failed to store engine part ${r2Key} via Worker proxy: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });
    },

    getBytes: (key) => {
      const r2Key = toEnginePartR2Key(options.scope, key);

      if (!r2Key.startsWith(ENGINE_PARTS_PREFIX) || !isSafeR2Key(r2Key)) {
        return Effect.fail(
          new PartStoreError({
            key,
            operation: "ownership",
            message: `Refused to read engine part outside engine-parts/: ${r2Key}`,
          }),
        );
      }

      return Effect.tryPromise({
        try: async (signal) => {
          const timeoutSignal = AbortSignal.timeout(PART_STORE_HTTP_TIMEOUT_MS);
          const combined = AbortSignal.any([signal, timeoutSignal]);

          const res = await fetchImpl(endpointFor(r2Key), {
            method: "GET",
            headers: {
              authorization: authHeader,
            },
            signal: combined,
          });

          if (res.status === 404) return null;

          if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
          }

          if (r2Key.startsWith(scopePrefix)) {
            touchedInScope.add(r2Key);
          }

          return new Uint8Array(await res.arrayBuffer());
        },
        catch: (cause) =>
          new PartStoreError({
            key,
            operation: "get",
            message: `Failed to read engine part ${r2Key} via Worker proxy: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });
    },

    cleanup: () =>
      Effect.forEach(
        [...new Set([...written, ...touchedInScope])],
        (r2Key) =>
          Effect.tryPromise({
            try: async () => {
              await fetchImpl(endpointFor(r2Key), {
                method: "DELETE",
                headers: { authorization: authHeader },
                signal: AbortSignal.timeout(PART_STORE_HTTP_TIMEOUT_MS),
              });
            },
            catch: () => undefined,
          }).pipe(Effect.ignore),
        { concurrency: 4 },
      ).pipe(Effect.asVoid),
  };
}

function createHttpRecordingBucket(options: {
  readonly workerOrigin: string;
  readonly secret: string;
  readonly fetchImpl: FetchLike;
}): HandoffBucket {
  const authHeader = `Bearer ${options.secret}`;

  return {
    put: (key, value, putOptions) =>
      Effect.tryPromise({
        try: async (signal) => {
          const bytes = Predicate.isString(value) ? new TextEncoder().encode(value) : value;
          const timeoutSignal = AbortSignal.timeout(RECORDING_HTTP_TIMEOUT_MS);
          const combined = AbortSignal.any([signal, timeoutSignal]);

          const res = await options.fetchImpl(
            `${options.workerOrigin}/internal/recordings/${key}`,
            {
              method: "PUT",
              headers: {
                authorization: authHeader,
                "content-type": putOptions?.httpMetadata?.contentType ?? "application/octet-stream",
                "content-length": String(bytes.byteLength),
              },
              body: new Uint8Array(bytes),
              signal: combined,
            },
          );

          if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
          }
        },
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }),
    get: () => Effect.succeed(null),
  };
}

const priorRunCache = new Map<string, PriorRunSnapshot>();

function rememberPriorRun(cacheKey: string, snapshot: PriorRunSnapshot): void {
  priorRunCache.delete(cacheKey);
  priorRunCache.set(cacheKey, snapshot);

  while (priorRunCache.size > MAX_PRIOR_RUN_CACHE_ENTRIES) {
    const oldest = priorRunCache.keys().next();

    if (oldest.done) break;

    priorRunCache.delete(oldest.value);
  }
}

export function clearContainerPriorRunCache(): void {
  priorRunCache.clear();
}

function loadCachedPriorRunSnapshot(options: {
  readonly source: IngestionSource;
  readonly runId: string;
  readonly priorSnapshotKey: string;
  readonly workerOrigin: string;
  readonly secret: string;
  readonly fetchImpl: FetchLike;
}): Effect.Effect<PriorRunSnapshot, PriorRunSnapshotLoadError> {
  return Effect.gen(function* () {
    const cacheKey = `${options.runId}\0${options.priorSnapshotKey}`;
    const cached = priorRunCache.get(cacheKey);

    if (cached !== undefined) {
      // Refresh LRU ordering.
      rememberPriorRun(cacheKey, cached);

      return cached;
    }

    if (
      !options.priorSnapshotKey.startsWith(ENGINE_PARTS_PREFIX) ||
      !isSafeR2Key(options.priorSnapshotKey)
    ) {
      return yield* Effect.fail(
        new PriorRunSnapshotLoadError({
          source: options.source,
          message: `Invalid priorSnapshotKey outside engine-parts/: ${options.priorSnapshotKey}`,
          transient: false,
        }),
      );
    }

    const bytes = yield* Effect.tryPromise({
      try: async (signal) => {
        const timeoutSignal = AbortSignal.timeout(PRIOR_SNAPSHOT_HTTP_TIMEOUT_MS);
        const combined = AbortSignal.any([signal, timeoutSignal]);

        const res = await options.fetchImpl(
          `${options.workerOrigin}/internal/engine-parts/${options.priorSnapshotKey}`,
          {
            method: "GET",
            headers: {
              authorization: `Bearer ${options.secret}`,
            },
            signal: combined,
          },
        );

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
        }

        return new Uint8Array(await res.arrayBuffer());
      },
      catch: (cause) =>
        new PriorRunSnapshotLoadError({
          source: options.source,
          message: `Failed to fetch prior snapshot ${options.priorSnapshotKey} from Worker proxy: ${cause instanceof Error ? cause.message : String(cause)}`,
          transient: true,
        }),
    });

    const decoded = yield* decodeEnginePriorRunSnapshotBytes(bytes, options.source);
    rememberPriorRun(cacheKey, decoded);

    return decoded;
  });
}

export interface ExecuteContainerEngineChunkOptions {
  readonly workerUrl?: string | undefined;
  readonly secret?: string | undefined;
  readonly proxyUrl?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly workerFetchImpl?: FetchLike | undefined;
  readonly curlOptions?: CurlTransportOptions | undefined;
  readonly photoMirror?: EnginePhotoMirror | undefined;
  readonly recording?: EngineChunkRecordingOptions | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Effect.Effect<void>) | undefined;
  readonly registeredOverride?: RegisteredEngineSource | undefined;
}

/**
 * Plain-JS container engine chunk entrypoint executed inside `IngestionContainer`
 * via `POST /engine/chunk`. Isolates Effect v4 completely inside the bundled
 * `dist/engine-container-runner.js` artifact so root `server.ts` (Effect v3)
 * communicates strictly via plain JSON-serializable objects.
 */
export async function executeContainerEngineChunk(
  rawPayload: ContainerEngineChunkRequest,
  options?: ExecuteContainerEngineChunkOptions,
): Promise<ContainerEngineChunkExecutionResult> {
  const decodedReq = Schema.decodeUnknownOption(ContainerEngineRequestSchema)(rawPayload);

  if (Option.isNone(decodedReq)) {
    return {
      ok: false,
      status: 400,
      error: "Invalid container engine chunk request payload.",
    };
  }

  const request = decodedReq.value;

  const registered =
    options?.registeredOverride !== undefined &&
    options.registeredOverride.source === request.source
      ? options.registeredOverride
      : isSupportedContainerEngineSource(request.source)
        ? CONTAINER_ENGINE_SOURCE_REGISTRY[request.source]
        : null;

  if (registered === null) {
    return {
      ok: false,
      status: 400,
      error: `Source "${request.source}" is not registered for container unified engine execution.`,
    };
  }

  if (request.smoke === true) {
    return {
      ok: true,
      response: {
        source: registered.source,
        status: "paused",
        terminal: false,
        cursor: request.cursor ?? null,
        pagesProcessed: 0,
        raw: 0,
        processed: 0,
        rejected: 0,
        duplicateVehicles: 0,
        vehicles: [],
        yards: [],
        observedVins: [],
        errors: [],
      },
    };
  }

  const env = options?.env ?? process.env;
  const rawWorkerUrl = request.workerUrl ?? options?.workerUrl ?? env.INGESTION_WORKER_URL;
  const workerOrigin = rawWorkerUrl !== undefined ? normalizeWorkerOrigin(rawWorkerUrl) : null;

  if (workerOrigin === null) {
    return {
      ok: false,
      status: 500,
      error: "INGESTION_WORKER_URL is required for container unified engine execution.",
    };
  }

  const secret = (options?.secret ?? env.INGESTION_CONTAINER_SECRET ?? "").trim();

  if (secret.length === 0) {
    return {
      ok: false,
      status: 500,
      error: "INGESTION_CONTAINER_SECRET is required for container unified engine execution.",
    };
  }

  if (request.priorSnapshotKey === undefined) {
    return {
      ok: false,
      status: 400,
      error: "priorSnapshotKey is required for container unified engine execution.",
    };
  }

  const workerFetch = options?.workerFetchImpl ?? options?.fetchImpl ?? globalThis.fetch;
  const upstreamFetch = options?.fetchImpl ?? globalThis.fetch;
  const proxyUrl = options?.proxyUrl ?? env.INGESTION_PROXY_URL;

  const program = Effect.gen(function* () {
    const startedAtMs = yield* Clock.currentTimeMillis;

    const hasExistingCursor = request.cursor !== undefined && request.cursor !== null;
    const decodedCursor = decodeEngineHostCursor(request.cursor);
    const maxCarryoverDays = Math.max(0, Math.floor(request.maxCarryoverDays ?? 0));

    const priorEnvelope =
      Option.isSome(decodedCursor) &&
      isResumableEngineEnvelope(
        toEngineCursorEnvelope(decodedCursor.value.envelope),
        registered.source,
        request.day,
        maxCarryoverDays,
      )
        ? toEngineCursorEnvelope(decodedCursor.value.envelope)
        : null;

    let restartFlag = hasExistingCursor && priorEnvelope === null;
    let engineRunId = priorEnvelope?.runId ?? request.runId;
    let prevPagesDone = priorEnvelope?.counts.pagesDone ?? 0;

    // SAFETY: request.day is schema-validated against IngestionDay (YYYY-MM-DD).
    const engineDay = request.day as EngineIngestionDay;

    const priorRun = yield* loadCachedPriorRunSnapshot({
      source: registered.source,
      runId: engineRunId,
      priorSnapshotKey: request.priorSnapshotKey ?? "",
      workerOrigin,
      secret,
      fetchImpl: workerFetch,
    }).pipe(
      Effect.mapError((err) => ({
        status: err.transient ? (503 as const) : (500 as const),
        error: err.message,
      })),
    );

    const httpAdapter = createHttpTransportAdapter(upstreamFetch);
    const curlAdapter = createCurlTransportAdapter(options?.curlOptions);
    const proxyAdapter = createBunProxyTransportAdapter({ proxyUrl, fetchImpl: upstreamFetch });

    const adapters = new Map<TransportKind, TransportAdapter>([
      ["http", httpAdapter],
      ["curl", curlAdapter],
      ["proxy", proxyAdapter],
    ]);

    const baseTransports: TransportRegistry = { adapters };

    let resolvedPhotoMirror: EnginePhotoMirror | undefined = options?.photoMirror;

    if (resolvedPhotoMirror === undefined) {
      const mirrorValidation = validateHostEnginePhotoMirrorConfig({
        mirrorUrl: env.DONOR_PHOTO_MIRROR_URL,
        mirrorToken: env.DONOR_PHOTO_MIRROR_TOKEN,
        appOrigin: env.NEXT_PUBLIC_APP_URL,
      });

      if (mirrorValidation.status === "configured") {
        const downloadTransport = Match.value(registered.transport).pipe(
          Match.when("proxy", () => proxyAdapter),
          Match.when("curl", () => curlAdapter),
          Match.orElse(() => httpAdapter),
        );

        resolvedPhotoMirror = createHostEnginePhotoMirror({
          ...mirrorValidation.config,
          downloadTransport,
          fetchImpl: upstreamFetch,
        });
      } else if (mirrorValidation.status === "invalid") {
        yield* Effect.logWarning(
          `Container photo mirror configuration is invalid; continuing without photo mirroring: ${mirrorValidation.message}`,
          { source: registered.source, day: request.day },
        );
      }
    }

    let scope: RunKeyScope = {
      source: registered.source,
      day: priorEnvelope?.day ?? engineDay,
      runId: engineRunId,
    };

    let partStore = createHttpEnginePartStore({
      workerOrigin,
      secret,
      scope,
      fetchImpl: workerFetch,
    });

    const chunkRecorder =
      request.recording?.enabled === true
        ? createEngineChunkRecorder({
            source: registered.source,
            day: request.day,
            runId: request.runId,
            chunkSeq: request.recording.chunkSeq,
            proxyUrl,
            ...(options?.recording !== undefined ? options.recording : undefined),
          })
        : null;

    const effectiveTransports =
      chunkRecorder !== null
        ? wrapTransportsWithRecorder(
            baseTransports,
            chunkRecorder,
            options?.now ?? (() => Date.now()),
          )
        : baseTransports;

    const recordingBucket =
      chunkRecorder !== null
        ? createHttpRecordingBucket({
            workerOrigin,
            secret,
            fetchImpl: workerFetch,
          })
        : null;

    const mapEngineError = (
      err: LimitOverrideError | PartStoreError,
    ): ContainerEngineErrorDetail => {
      const isTransientPartStore =
        err instanceof PartStoreError && (err.operation === "get" || err.operation === "put");

      return {
        status: isTransientPartStore ? 503 : 500,
        error: `Unified engine chunk error for ${registered.source}: ${err.message}`,
      };
    };

    const runAttempt = (
      cursorToResume: EngineCursorEnvelope | null,
      runIdToUse: string,
      storeToUse: CleanupableEnginePartStore,
    ) =>
      registered.runChunk({
        day: engineDay,
        runId: runIdToUse,
        cursor: cursorToResume,
        partStore: storeToUse,
        transports: effectiveTransports,
        priorState: priorRun,
        ...(maxCarryoverDays > 0 ? { maxCarryoverDays } : undefined),
        ...(resolvedPhotoMirror !== undefined ? { photoMirror: resolvedPhotoMirror } : undefined),
        now: options?.now,
        sleep: options?.sleep,
      });

    const rawAttempt = runAttempt(priorEnvelope, engineRunId, partStore).pipe(
      Effect.catchIf(
        (err): err is PartStoreError =>
          priorEnvelope !== null &&
          err instanceof PartStoreError &&
          isCorruptOrMissingPartStoreError(err),
        () =>
          Effect.gen(function* () {
            yield* partStore.cleanup();
            restartFlag = true;
            engineRunId = request.runId;
            prevPagesDone = 0;
            scope = {
              source: registered.source,
              day: engineDay,
              runId: engineRunId,
            };
            partStore = createHttpEnginePartStore({
              workerOrigin,
              secret,
              scope,
              fetchImpl: workerFetch,
            });

            return yield* runAttempt(null, engineRunId, partStore);
          }),
      ),
      Effect.mapError(mapEngineError),
    );

    const outcome = yield* chunkRecorder !== null && recordingBucket !== null
      ? rawAttempt.pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
              ? Effect.sync(() => {
                  chunkRecorder.release();
                })
              : chunkRecorder.flush(recordingBucket).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning(
                      "Unexpected container unified engine page recording flush failure",
                      {
                        source: registered.source,
                        day: request.day,
                        runId: request.runId,
                        chunkSeq: request.recording?.chunkSeq ?? 1,
                        cause: Cause.pretty(cause).slice(0, 300),
                      },
                    ),
                  ),
                  Effect.ensuring(
                    Effect.sync(() => {
                      chunkRecorder.release();
                    }),
                  ),
                  Effect.asVoid,
                ),
          ),
        )
      : rawAttempt;

    const finishedAtMs = yield* Clock.currentTimeMillis;
    const elapsedMs = Math.max(0, finishedAtMs - startedAtMs);

    return yield* translateEngineChunkOutcome({
      source: registered.source,
      outcome,
      partStore,
      prevPagesDone,
      restartFlag,
      elapsedMs,
    }).pipe(
      Effect.mapError((err: ChunkRunnerError) => ({
        status: err.transient ? (503 as const) : (500 as const),
        error: err.message,
      })),
    );
  });

  const result = await Effect.runPromise(Effect.result(program));

  if (Result.isFailure(result)) {
    return {
      ok: false,
      status: result.failure.status,
      error: result.failure.error,
    };
  }

  return {
    ok: true,
    response: result.success,
  };
}
