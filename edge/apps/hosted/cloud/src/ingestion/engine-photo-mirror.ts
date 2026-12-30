import { ENGINE_LIMITS } from "@junkyard-index/crawlers/engine/limits";
import {
  createRemoteR2PhotoMirror,
  type EnginePhotoMirror,
} from "@junkyard-index/crawlers/engine/photo-mirror";
import type {
  FetchLike,
  HeaderRecord,
  TransportAdapter,
} from "@junkyard-index/crawlers/engine/transport";
import { Effect, Predicate, Result } from "effect";

const MIRRORED_PHOTO_INTERNAL_PREFIX = "/internal/mirrored-photos/";
const MAX_IN_PASS_PHOTO_CACHE = 2_000;
const PHOTO_MIRROR_MAX_BYTES = 4_000_000;
const NULL_BODY_HTTP_STATUSES = new Set([101, 204, 205, 304]);
const MIN_REMOTE_TIMEOUT_MS = 1_000;

export const DEFAULT_PHOTO_APP_ORIGIN = "https://junkyardindex.com";

export interface HostEnginePhotoMirrorConfig {
  readonly mirrorUrl: string;
  readonly mirrorToken: string;
  readonly appOrigin?: string | undefined;
  /** Optional source transport adapter (HTTP runner or proxy container) used for image downloads. */
  readonly downloadTransport?: TransportAdapter | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly delayFn?: ((ms: number) => Promise<void>) | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ValidatedHostEnginePhotoMirrorConfig {
  readonly mirrorUrl: string;
  readonly mirrorToken: string;
  readonly appOrigin: string;
}

export type HostEnginePhotoMirrorValidation =
  | { readonly status: "unconfigured" }
  | { readonly status: "configured"; readonly config: ValidatedHostEnginePhotoMirrorConfig }
  | { readonly status: "invalid"; readonly message: string };

function parseBareHttpsOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  const parsed = URL.parse(trimmed);

  if (
    parsed === null ||
    parsed.protocol !== "https:" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.pathname !== "/" ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null;
  }

  return parsed.origin;
}

function normalizeMirrorApiOrigin(raw: string): string {
  const origin = parseBareHttpsOrigin(raw);

  if (origin === null) {
    throw new Error(
      "Invalid DONOR_PHOTO_MIRROR_URL: must be a bare https:// origin without path, credentials, query, or hash.",
    );
  }

  return origin;
}

/**
 * Validates photo mirror configuration without throwing so a malformed
 * `DONOR_PHOTO_MIRROR_URL` or `NEXT_PUBLIC_APP_URL` degrades cleanly instead
 * of aborting an ingestion pass.
 */
export function validateHostEnginePhotoMirrorConfig(input: {
  readonly mirrorUrl?: string | undefined;
  readonly mirrorToken?: string | undefined;
  readonly appOrigin?: string | undefined;
}): HostEnginePhotoMirrorValidation {
  const rawMirrorUrl = input.mirrorUrl?.trim();
  const mirrorToken = input.mirrorToken?.trim();

  if (
    rawMirrorUrl === undefined ||
    rawMirrorUrl.length === 0 ||
    mirrorToken === undefined ||
    mirrorToken.length === 0
  ) {
    return { status: "unconfigured" };
  }

  const mirrorUrl = parseBareHttpsOrigin(rawMirrorUrl);

  if (mirrorUrl === null) {
    return {
      status: "invalid",
      message:
        "Invalid DONOR_PHOTO_MIRROR_URL: must be a bare https:// origin without path, credentials, query, or hash.",
    };
  }

  const rawAppOrigin = input.appOrigin?.trim();

  const appOrigin =
    rawAppOrigin !== undefined && rawAppOrigin.length > 0
      ? parseBareHttpsOrigin(rawAppOrigin)
      : DEFAULT_PHOTO_APP_ORIGIN;

  if (appOrigin === null) {
    return {
      status: "invalid",
      message:
        "Invalid NEXT_PUBLIC_APP_URL: must be a bare https:// origin without path, credentials, query, or hash.",
    };
  }

  return {
    status: "configured",
    config: {
      mirrorUrl,
      mirrorToken,
      appOrigin,
    },
  };
}

function toHeaderRecord(headersInit: HeadersInit | undefined): HeaderRecord {
  if (headersInit === undefined) return {};
  const headers = new Headers(headersInit);

  return Object.fromEntries(headers.entries());
}

function buildDownloadResponseHeaders(rawHeaders: Readonly<Record<string, string>>): Headers {
  const headers = new Headers();

  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();

    // Remote/local transports already return decoded payload bytes.
    if (lower === "content-encoding" || lower === "transfer-encoding") continue;

    headers.set(key, value);
  }

  return headers;
}

function createTransportPhotoDownloadFetch(
  transport: TransportAdapter,
  timeoutMs: number,
): FetchLike {
  const clampedTimeoutMs = Math.max(MIN_REMOTE_TIMEOUT_MS, timeoutMs);

  return async (input, init) => {
    const url = input instanceof URL ? input.href : input;
    const signal = init?.signal ?? new AbortController().signal;

    const result = await Effect.runPromise(
      Effect.result(
        transport.send({
          url,
          method: "GET",
          headers: toHeaderRecord(init?.headers),
          timeoutMs: clampedTimeoutMs,
          maxBodyBytes: PHOTO_MIRROR_MAX_BYTES,
          signal,
          followRedirects: true,
          allowCrossHostRedirect: true,
          binaryBody: true,
        }),
      ),
      { signal },
    );

    if (Result.isFailure(result)) {
      const failure = result.failure;

      if (Predicate.isTagged("TruncatedBody")(failure)) {
        // Surface > 4 MB payloads as oversized without tripping the per-yard
        // transport circuit breaker inside runner-photos.ts.
        return new Response(null, {
          status: 200,
          headers: { "content-length": String(PHOTO_MIRROR_MAX_BYTES + 1) },
        });
      }

      throw new Error(failure.detail);
    }

    const raw = result.success;
    const headers = buildDownloadResponseHeaders(raw.headers);

    const bodyBytes =
      raw.rawBytes !== undefined
        ? new Uint8Array(raw.rawBytes)
        : raw.body.length > 0
          ? new TextEncoder().encode(raw.body)
          : null;

    if (NULL_BODY_HTTP_STATUSES.has(raw.status) || bodyBytes === null) {
      return new Response(null, { status: raw.status, headers });
    }

    return new Response(bodyBytes, { status: raw.status, headers });
  };
}

function rememberBoundedSetEntry(set: Set<string>, key: string, maxEntries: number): void {
  if (set.has(key)) return;

  if (set.size >= maxEntries) {
    const oldest = set.values().next();

    if (!oldest.done) set.delete(oldest.value);
  }

  set.add(key);
}

function rememberBoundedMapEntry(
  map: Map<string, string>,
  key: string,
  value: string,
  maxEntries: number,
): void {
  if (map.has(key)) return;

  if (map.size >= maxEntries) {
    const oldest = map.keys().next();

    if (!oldest.done) map.delete(oldest.value);
  }

  map.set(key, value);
}

/**
 * Builds the production `EnginePhotoMirror` host adapter for `DailyIngestion`
 * and container-hosted unified engine runs.
 */
export function createHostEnginePhotoMirror(
  config: HostEnginePhotoMirrorConfig,
): EnginePhotoMirror {
  const apiOrigin = normalizeMirrorApiOrigin(config.mirrorUrl);
  const internalToken = config.mirrorToken.trim();

  if (internalToken.length === 0) {
    throw new Error("DONOR_PHOTO_MIRROR_TOKEN must be a non-empty string.");
  }

  const trimmedAppOrigin = config.appOrigin?.trim();

  const appOrigin =
    trimmedAppOrigin !== undefined && trimmedAppOrigin.length > 0
      ? trimmedAppOrigin
      : DEFAULT_PHOTO_APP_ORIGIN;

  const uploadFetch: FetchLike = config.fetchImpl ?? globalThis.fetch;

  const downloadFetch: FetchLike =
    config.downloadTransport !== undefined
      ? createTransportPhotoDownloadFetch(
          config.downloadTransport,
          config.timeoutMs ?? ENGINE_LIMITS.photoMirrorTimeoutMs,
        )
      : uploadFetch;

  const uploadPrefix = `${apiOrigin}${MIRRORED_PHOTO_INTERNAL_PREFIX}`;
  const uploadedTargetKeys = new Set<string>();
  const preservedBySourceKey = new Map<string, string>();

  const dedupingFetch: FetchLike = async (input, init) => {
    const url = input instanceof URL ? input.href : input;
    const method = (init?.method ?? "GET").toUpperCase();

    if (method === "PUT" && url.startsWith(uploadPrefix)) {
      const targetKey = url.slice(uploadPrefix.length);

      if (uploadedTargetKeys.has(targetKey)) {
        return new Response(null, { status: 204 });
      }

      const response = await uploadFetch(input, init);

      if (response.ok) {
        rememberBoundedSetEntry(uploadedTargetKeys, targetKey, MAX_IN_PASS_PHOTO_CACHE);
      }

      return response;
    }

    return downloadFetch(input, init);
  };

  const remoteMirror = createRemoteR2PhotoMirror({
    apiOrigin,
    internalToken,
    appOrigin,
    fetchImpl: dedupingFetch,
    ...(config.delayFn !== undefined ? { delayFn: config.delayFn } : undefined),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : undefined),
  });

  return {
    preserve: (request, month, options) => {
      const sourceKey = `${month}\0${request.sourceUrl}`;
      const cachedUrl = preservedBySourceKey.get(sourceKey);

      if (cachedUrl !== undefined) {
        return Effect.succeed({
          kind: "preserved" as const,
          imageUrl: cachedUrl,
        });
      }

      return remoteMirror.preserve(request, month, options).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (result.kind === "preserved") {
              rememberBoundedMapEntry(
                preservedBySourceKey,
                sourceKey,
                result.imageUrl,
                MAX_IN_PASS_PHOTO_CACHE,
              );
            }
          }),
        ),
      );
    },
  };
}

/**
 * Resolves a host `EnginePhotoMirror` from Worker or container config,
 * returning `undefined` when photo mirroring is intentionally unconfigured.
 */
export function resolveHostEnginePhotoMirror(input: {
  readonly mirrorUrl?: string | undefined;
  readonly mirrorToken?: string | undefined;
  readonly appOrigin?: string | undefined;
  readonly downloadTransport?: TransportAdapter | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly delayFn?: ((ms: number) => Promise<void>) | undefined;
  readonly timeoutMs?: number | undefined;
}): EnginePhotoMirror | undefined {
  const mirrorUrl = input.mirrorUrl?.trim();
  const mirrorToken = input.mirrorToken?.trim();

  if (
    mirrorUrl === undefined ||
    mirrorUrl.length === 0 ||
    mirrorToken === undefined ||
    mirrorToken.length === 0
  ) {
    return undefined;
  }

  return createHostEnginePhotoMirror({
    mirrorUrl,
    mirrorToken,
    appOrigin: input.appOrigin,
    downloadTransport: input.downloadTransport,
    fetchImpl: input.fetchImpl,
    delayFn: input.delayFn,
    timeoutMs: input.timeoutMs,
  });
}
