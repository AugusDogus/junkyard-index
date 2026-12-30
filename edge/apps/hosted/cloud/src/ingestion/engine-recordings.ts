import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { RuntimeContext } from "alchemy";
import type { JsonValue, TransportKind } from "@junkyard-index/crawlers/engine/public";
import type {
  HeaderRecord,
  TransportAdapter,
  TransportFetchRequest,
  TransportRawBodyStream,
  TransportRawResponse,
  TransportRegistry,
} from "@junkyard-index/crawlers/engine/transport";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Effect, Option, Schema } from "effect";
import type { HandoffBucket } from "./handoff-store.ts";
import { buildRecordingChunkKey } from "./recordings.ts";

/**
 * Per-page raw capture cap (4 MiB). Matches `WORKER_MAX_PAGE_RAW_BYTES` and
 * captures `millerstown`'s ~3.9 MiB PDF without truncation.
 */
export const ENGINE_RECORDING_MAX_PAGE_RAW_BYTES = 4 * 1024 * 1024;

/**
 * Per-chunk compressed `.rec` bundle cap (4 MiB) in `DailyIngestion` Worker.
 * Tighter than the 6 MiB standalone HTTP worker cap because `DailyIngestion`
 * runs up to 10 concurrent lanes in one 128 MB isolate.
 */
export const ENGINE_RECORDING_MAX_BUNDLE_COMPRESSED_BYTES = 4 * 1024 * 1024;

/**
 * Isolate-wide compressed recording buffer ceiling (16 MiB) shared across all
 * concurrently active unified-engine lanes in one Cloudflare Worker isolate.
 * Even 10 worst-case lanes peaking together stay at <= 16 MiB buffered plus
 * one 4 MiB contiguous upload buffer (20 MiB total, well inside 128 MB).
 */
export const ENGINE_RECORDING_MAX_ISOLATE_COMPRESSED_BYTES = 16 * 1024 * 1024;

export const ENGINE_RECORDING_MAX_REQUEST_BODY_BYTES = 64 * 1024;
const ENGINE_RECORDING_UPLOAD_TIMEOUT_MS = 10_000;

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const EMPTY_BYTES = new Uint8Array(0);

const REDACTED_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
]);

const SENSITIVE_FIELD_RE =
  /(?:^|[_-])(?:pass(?:word|wd)?|secret|token|api_?key|key|auth(?:orization)?|cookie|proxy(?:_url)?)$/u;

const URL_CREDENTIALS_RE = /(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/giu;
const EXISTING_EVOMI_SESSION_RE = /_session-[a-zA-Z0-9]+/gu;

const INTERNAL_HOSTS = new Set(["ingestion-http-runner", "container", "api.cloudflare.com"]);

const INTERNAL_SUFFIXES = [
  ".hyperbrowser.ai",
  ".onkernel.com",
  ".browserbase.com",
  ".sentry.io",
  ".upstash.io",
  ".turso.io",
  ".vercel-storage.com",
];

const textEncoder = new TextEncoder();
const textDecoderLenient = new TextDecoder("utf-8", { fatal: false });
const isString = Schema.is(Schema.String);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

type WireRecordingTransport = "http" | "browser" | "curl";

interface RecordedPageHeader {
  readonly version: 1;
  readonly seq: number;
  readonly source: IngestionSource;
  readonly day: string;
  readonly runId: string;
  readonly chunkSeq: number;
  readonly transport: WireRecordingTransport;
  readonly method: string;
  readonly url: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly fetchedAt: number;
  readonly cfCacheStatus: string | null;
  readonly ageSeconds: number | null;
  readonly contentType: string | null;
  readonly headers: Readonly<Record<string, string>>;
  readonly requestContentType: string | null;
  readonly requestBody: string | null;
  readonly requestBodyTruncated: boolean;
  readonly requestBodySha256: string | null;
  readonly rawBytes: number;
  readonly sha256: string;
  readonly truncated: boolean;
}

export interface IsolateRecordingBudget {
  readonly maxBytes: number;
  readonly inUseBytes: () => number;
  readonly tryReserve: (bytes: number) => boolean;
  readonly release: (bytes: number) => void;
}

export function createIsolateRecordingBudget(
  maxBytes = ENGINE_RECORDING_MAX_ISOLATE_COMPRESSED_BYTES,
): IsolateRecordingBudget {
  const cap = Math.max(0, Math.floor(maxBytes));
  let inUse = 0;

  return {
    maxBytes: cap,
    inUseBytes: () => inUse,
    tryReserve: (bytes) => {
      if (bytes <= 0) return true;

      if (inUse + bytes > cap) return false;

      inUse += bytes;

      return true;
    },
    release: (bytes) => {
      if (bytes <= 0) return;

      inUse = Math.max(0, inUse - bytes);
    },
  };
}

const defaultIsolateRecordingBudget = createIsolateRecordingBudget();

export interface EngineChunkRecordingOptions {
  readonly maxPageRawBytes?: number | undefined;
  readonly maxBundleCompressedBytes?: number | undefined;
  readonly uploadTimeoutMs?: number | undefined;
  readonly isolateBudget?: IsolateRecordingBudget | undefined;
  readonly proxyUrl?: string | undefined;
}

interface EngineChunkRecorderConfig extends EngineChunkRecordingOptions {
  readonly source: IngestionSource;
  readonly day: string;
  readonly runId: string;
  readonly chunkSeq: number;
}

interface EngineRecordingFlushResult {
  readonly key: string;
  readonly uploaded: boolean;
  readonly pages: number;
  readonly truncatedPages: number;
  readonly captureErrors: number;
  readonly bundleBytes: number;
}

interface EngineChunkRecorder {
  readonly key: string;
  readonly maxPageRawBytes: number;
  readonly pageCount: () => number;
  readonly recordPage: (entry: {
    readonly transport: TransportKind;
    readonly request: TransportFetchRequest;
    readonly response: TransportRawResponse;
    readonly fetchedAt: number;
    readonly bodyBytes: Uint8Array;
    readonly truncated: boolean;
  }) => void;
  readonly flush: (bucket: HandoffBucket) => Effect.Effect<EngineRecordingFlushResult>;
  readonly release: () => void;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function hexCharPattern(ch: string): string {
  return /[a-fA-F]/u.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch;
}

function replaceMaybePercentEncoded(text: string, secret: string, replacement: string): string {
  if (secret.length < 4) return text;

  if (!/%[0-9a-fA-F]{2}/u.test(secret)) {
    return text.replaceAll(secret, replacement);
  }

  const pattern = escapeRegexLiteral(secret).replace(
    /%([0-9a-fA-F])([0-9a-fA-F])/gu,
    (_m, h1: string, h2: string) => `%${hexCharPattern(h1)}${hexCharPattern(h2)}`,
  );

  return text.replace(new RegExp(pattern, "gu"), replacement);
}

function redactCredentials(text: string, proxyUrl?: string): string {
  let out = text;
  const trimmed = proxyUrl?.trim();

  if (trimmed) {
    out = replaceMaybePercentEncoded(out, trimmed, "[REDACTED_PROXY]");
    const parsed = URL.parse(trimmed);

    if (parsed !== null && (parsed.username || parsed.password)) {
      const rawPassword = parsed.password;
      const rawBasePassword = rawPassword.replace(EXISTING_EVOMI_SESSION_RE, "");

      let decodedPassword = rawPassword;

      try {
        decodedPassword = decodeURIComponent(rawPassword);
      } catch {
        // Keep raw password if percent-encoding is malformed.
      }

      const basePassword = decodedPassword.replace(EXISTING_EVOMI_SESSION_RE, "");
      const userinfo = `${parsed.username}:${parsed.password}@`;

      out = replaceMaybePercentEncoded(out, userinfo, "***:***@");
      out = replaceMaybePercentEncoded(out, rawPassword, "***");
      out = replaceMaybePercentEncoded(out, rawBasePassword, "***");

      if (decodedPassword.length >= 4) out = out.replaceAll(decodedPassword, "***");

      if (basePassword.length >= 4) out = out.replaceAll(basePassword, "***");
    }
  }

  return out.replace(URL_CREDENTIALS_RE, "$1***:***@");
}

function isSensitiveField(key: string): boolean {
  return SENSITIVE_FIELD_RE.test(key.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase());
}

interface RedactedJsonResult {
  readonly value: JsonValue;
  readonly changed: boolean;
}

function redactJsonValue(value: JsonValue, proxyUrl?: string): RedactedJsonResult {
  if (isString(value)) {
    const cleaned = redactCredentials(value, proxyUrl);

    return { value: cleaned, changed: cleaned !== value };
  }

  if (Array.isArray(value)) {
    let changed = false;
    const out: JsonValue[] = [];

    for (const item of value) {
      const next = redactJsonValue(item, proxyUrl);

      if (next.changed) changed = true;

      out.push(next.value);
    }

    return { value: out, changed };
  }

  if (value !== null && !Schema.is(Schema.Number)(value) && !Schema.is(Schema.Boolean)(value)) {
    let changed = false;
    const entries: [string, JsonValue][] = [];

    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveField(k)) {
        changed = true;
        entries.push([k, "[REDACTED]"]);
      } else {
        const next = redactJsonValue(v, proxyUrl);

        if (next.changed) changed = true;

        entries.push([k, next.value]);
      }
    }

    return { value: Object.fromEntries(entries), changed };
  }

  return { value, changed: false };
}

function redactRequestBodyText(raw: string, contentType: string | null, proxyUrl?: string): string {
  const lower = contentType?.toLowerCase() ?? "";
  const trimmed = raw.trimStart();

  if (lower.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const decoded = decodeJson(raw);

    if (Option.isSome(decoded)) {
      const redacted = redactJsonValue(decoded.value, proxyUrl);

      return redacted.changed ? JSON.stringify(redacted.value) : raw;
    }
  }

  if (lower.includes("application/x-www-form-urlencoded")) {
    let changed = false;
    const out = new URLSearchParams();

    for (const [k, v] of new URLSearchParams(raw).entries()) {
      if (isSensitiveField(k)) {
        changed = true;
        out.append(k, "[REDACTED]");
      } else {
        const cleaned = redactCredentials(v, proxyUrl);

        if (cleaned !== v) changed = true;

        out.append(k, cleaned);
      }
    }

    return changed ? out.toString() : raw;
  }

  return redactCredentials(raw, proxyUrl);
}

interface CapturedRequestBody {
  readonly contentType: string | null;
  readonly body: string | null;
  readonly truncated: boolean;
  readonly sha256: string | null;
}

function captureRequestBody(
  body: string | undefined,
  headers: HeaderRecord,
  proxyUrl?: string,
): CapturedRequestBody {
  let contentType: string | null = null;

  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase().trim() === "content-type") {
      contentType = v.trim() || null;
      break;
    }
  }

  if (body === undefined) {
    return { contentType, body: null, truncated: false, sha256: null };
  }

  const cleaned = redactRequestBodyText(body, contentType, proxyUrl);
  const bytes = textEncoder.encode(cleaned);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const truncated = bytes.byteLength > ENGINE_RECORDING_MAX_REQUEST_BODY_BYTES;

  const keptBody = truncated
    ? textDecoderLenient.decode(bytes.subarray(0, ENGINE_RECORDING_MAX_REQUEST_BODY_BYTES))
    : cleaned;

  return {
    contentType,
    body: keptBody,
    truncated,
    sha256,
  };
}

function sanitizeResponseHeaders(headers: HeaderRecord, proxyUrl?: string) {
  const out: Record<string, string> = {};
  let contentType: string | null = null;
  let cfCacheStatus: string | null = null;
  let ageSeconds: number | null = null;

  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.toLowerCase().trim();

    if (!key || REDACTED_HEADERS.has(key)) continue;

    const val = redactCredentials(rawVal, proxyUrl);
    out[key] = key in out ? `${out[key]}, ${val}` : val;

    if (key === "content-type" && contentType === null) {
      contentType = val.trim() || null;
    } else if (key === "cf-cache-status" && cfCacheStatus === null) {
      cfCacheStatus = val.trim() || null;
    } else if (key === "age" && ageSeconds === null && /^\d+$/u.test(val.trim())) {
      const parsedAge = Number(val.trim());

      if (Number.isSafeInteger(parsedAge)) ageSeconds = parsedAge;
    }
  }

  return { headers: out, contentType, cfCacheStatus, ageSeconds };
}

function shouldSkipRecordingUrl(rawUrl: string): boolean {
  const parsed = URL.parse(rawUrl);

  if (parsed === null) return true;

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;

  const host = parsed.hostname.toLowerCase();

  return INTERNAL_HOSTS.has(host) || INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function toWireTransport(kind: TransportKind): WireRecordingTransport {
  if (kind === "browser" || kind === "curl") return kind;

  return "http";
}

function concatBytes(chunks: readonly Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return out;
}

function encodeUint32Be(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value, false);

  return buf;
}

interface CappedEncodedText {
  readonly bytes: Uint8Array;
  readonly truncated: boolean;
}

function encodeTextCapped(text: string, maxBytes: number, copyExact = false): CappedEncodedText {
  if (text.length === 0) {
    return { bytes: EMPTY_BYTES, truncated: false };
  }

  if (maxBytes <= 0) {
    return { bytes: EMPTY_BYTES, truncated: true };
  }

  const cap = Math.min(maxBytes, text.length * 3);
  const buf = new Uint8Array(cap);
  const { read, written } = textEncoder.encodeInto(text, buf);
  const truncated = read < text.length;

  if (written === 0) {
    return { bytes: EMPTY_BYTES, truncated };
  }

  const bytes =
    written === buf.byteLength ? buf : copyExact ? buf.slice(0, written) : buf.subarray(0, written);

  return { bytes, truncated };
}

export function createEngineChunkRecorder(config: EngineChunkRecorderConfig): EngineChunkRecorder {
  const key = buildRecordingChunkKey({
    day: config.day,
    source: config.source,
    runId: config.runId,
    chunkSeq: config.chunkSeq,
  });

  const maxPageRawBytes = Math.max(
    1,
    Math.floor(config.maxPageRawBytes ?? ENGINE_RECORDING_MAX_PAGE_RAW_BYTES),
  );

  const maxBundleCompressedBytes = Math.max(
    1024,
    Math.floor(config.maxBundleCompressedBytes ?? ENGINE_RECORDING_MAX_BUNDLE_COMPRESSED_BYTES),
  );

  const uploadTimeoutMs = Math.max(
    1,
    Math.floor(config.uploadTimeoutMs ?? ENGINE_RECORDING_UPLOAD_TIMEOUT_MS),
  );

  const isolateBudget = config.isolateBudget ?? defaultIsolateRecordingBudget;
  const proxyUrl = config.proxyUrl ?? process.env.INGESTION_PROXY_URL?.trim();

  const frames: Uint8Array[] = [];
  let seq = 0;
  let pages = 0;
  let truncatedPages = 0;
  let captureErrors = 0;
  let firstCaptureError: string | null = null;
  let committedBytes = 0;
  let reservedIsolateBytes = 0;
  let flushing = false;
  let released = false;

  const release = (): void => {
    if (released) return;

    released = true;
    frames.length = 0;

    if (reservedIsolateBytes > 0) {
      isolateBudget.release(reservedIsolateBytes);
      reservedIsolateBytes = 0;
    }
  };

  const recordPage: EngineChunkRecorder["recordPage"] = (entry) => {
    if (released || shouldSkipRecordingUrl(entry.request.url)) return;

    try {
      seq += 1;
      const pageSeq = seq;
      const sanitized = sanitizeResponseHeaders(entry.response.headers, proxyUrl);
      const capturedReq = captureRequestBody(entry.request.body, entry.request.headers, proxyUrl);

      const rawOverCap = entry.bodyBytes.byteLength > maxPageRawBytes;
      let truncated = entry.truncated || rawOverCap;

      const keptBody = rawOverCap ? entry.bodyBytes.subarray(0, maxPageRawBytes) : entry.bodyBytes;

      const rawBytes = keptBody.byteLength;

      const sha256 =
        rawBytes === 0 ? EMPTY_SHA256 : createHash("sha256").update(keptBody).digest("hex");

      const compressedBody = rawBytes === 0 ? EMPTY_BYTES : new Uint8Array(gzipSync(keptBody));

      const makeHeaderBytes = (isTruncated: boolean, bodySha: string, bodyRawBytes: number) =>
        textEncoder.encode(
          JSON.stringify({
            version: 1,
            seq: pageSeq,
            source: config.source,
            day: config.day,
            runId: config.runId,
            chunkSeq: config.chunkSeq,
            transport: toWireTransport(entry.transport),
            method: entry.request.method.toUpperCase(),
            url: redactCredentials(entry.request.url, proxyUrl),
            finalUrl: redactCredentials(entry.response.finalUrl || entry.request.url, proxyUrl),
            status: entry.response.status,
            fetchedAt: Number.isFinite(entry.fetchedAt) ? Math.floor(entry.fetchedAt) : Date.now(),
            cfCacheStatus: sanitized.cfCacheStatus,
            ageSeconds: sanitized.ageSeconds,
            contentType: sanitized.contentType,
            headers: sanitized.headers,
            requestContentType: capturedReq.contentType,
            requestBody: capturedReq.body,
            requestBodyTruncated: capturedReq.truncated,
            requestBodySha256: capturedReq.sha256,
            rawBytes: bodyRawBytes,
            sha256: bodySha,
            truncated: isTruncated,
          } satisfies RecordedPageHeader),
        );

      let headerBytes = makeHeaderBytes(truncated, sha256, rawBytes);
      let bodyChunk = compressedBody;
      let frameBytes = 8 + headerBytes.byteLength + bodyChunk.byteLength;

      const fitsChunkCap = committedBytes + frameBytes <= maxBundleCompressedBytes;
      let reserved = fitsChunkCap && isolateBudget.tryReserve(frameBytes);

      if (!reserved) {
        truncated = true;
        bodyChunk = EMPTY_BYTES;
        headerBytes = makeHeaderBytes(true, EMPTY_SHA256, 0);
        frameBytes = 8 + headerBytes.byteLength;

        const markerFitsChunk = committedBytes + frameBytes <= maxBundleCompressedBytes;
        reserved = markerFitsChunk && isolateBudget.tryReserve(frameBytes);

        if (!reserved) {
          truncatedPages += 1;

          return;
        }
      }

      frames.push(
        encodeUint32Be(headerBytes.byteLength),
        headerBytes,
        encodeUint32Be(bodyChunk.byteLength),
      );

      if (bodyChunk.byteLength > 0) frames.push(bodyChunk);

      committedBytes += frameBytes;
      reservedIsolateBytes += frameBytes;
      pages += 1;

      if (truncated) truncatedPages += 1;
    } catch (err) {
      // Best-effort recording: never throw into transport or abort a crawl.
      captureErrors += 1;

      if (firstCaptureError === null) {
        const message = err instanceof Error ? err.message : String(err);
        firstCaptureError = redactCredentials(message, proxyUrl).slice(0, 300);
      }
    }
  };

  const flush = (bucket: HandoffBucket): Effect.Effect<EngineRecordingFlushResult> =>
    Effect.suspend(() => {
      if (flushing || released || pages === 0 || committedBytes === 0) {
        const droppedCaptureErrors = captureErrors;
        const sampleError = firstCaptureError;

        const emptyResult: EngineRecordingFlushResult = {
          key,
          uploaded: false,
          pages,
          truncatedPages,
          captureErrors: droppedCaptureErrors,
          bundleBytes: 0,
        };

        release();

        if (droppedCaptureErrors > 0) {
          return Effect.logWarning(
            "Unified engine page recording captured no pages after capture errors",
            {
              source: config.source,
              day: config.day,
              runId: config.runId,
              chunkSeq: config.chunkSeq,
              key,
              captureErrors: droppedCaptureErrors,
              ...(sampleError !== null ? { sampleError } : undefined),
            },
          ).pipe(Effect.as(emptyResult));
        }

        return Effect.succeed(emptyResult);
      }

      flushing = true;

      const uploadedPages = pages;
      const uploadedTruncated = truncatedPages;
      const uploadedCaptureErrors = captureErrors;
      const sampleError = firstCaptureError;
      const expectedBytes = committedBytes;

      const makeFlushResult = (
        uploaded: boolean,
        bundleBytes: number,
      ): EngineRecordingFlushResult => ({
        key,
        uploaded,
        pages: uploadedPages,
        truncatedPages: uploadedTruncated,
        captureErrors: uploadedCaptureErrors,
        bundleBytes,
      });

      return Effect.suspend(() => {
        const bundle = concatBytes(frames, expectedBytes);
        // Drop per-frame references immediately before awaiting R2 I/O so only the
        // single contiguous upload buffer stays live during the PUT.
        frames.length = 0;

        const bundleBytes = bundle.byteLength;

        return bucket
          .put(key, bundle, {
            httpMetadata: { contentType: "application/octet-stream" },
            customMetadata: {
              source: config.source,
              day: config.day,
              runId: config.runId,
              chunkSeq: String(config.chunkSeq),
              pages: String(uploadedPages),
              truncatedPages: String(uploadedTruncated),
            },
          })
          .pipe(
            Effect.provide(RuntimeContext.phantom),
            Effect.as(true),
            Effect.timeoutOption(uploadTimeoutMs),
            Effect.interruptible,
            Effect.flatMap((result): Effect.Effect<EngineRecordingFlushResult> => {
              if (Option.isSome(result)) {
                const flushResult = makeFlushResult(true, bundleBytes);

                if (uploadedTruncated > 0 || uploadedCaptureErrors > 0) {
                  return Effect.logWarning(
                    "Uploaded unified engine page recording with truncated or errored pages",
                    {
                      source: config.source,
                      day: config.day,
                      runId: config.runId,
                      chunkSeq: config.chunkSeq,
                      key,
                      pages: uploadedPages,
                      truncatedPages: uploadedTruncated,
                      captureErrors: uploadedCaptureErrors,
                      ...(sampleError !== null ? { sampleError } : undefined),
                      bundleBytes,
                    },
                  ).pipe(Effect.as(flushResult));
                }

                return Effect.succeed(flushResult);
              }

              return Effect.logWarning("Timed out uploading unified engine page recording to R2", {
                source: config.source,
                day: config.day,
                runId: config.runId,
                chunkSeq: config.chunkSeq,
                key,
                timeoutMs: uploadTimeoutMs,
                pages: uploadedPages,
                truncatedPages: uploadedTruncated,
                captureErrors: uploadedCaptureErrors,
                ...(sampleError !== null ? { sampleError } : undefined),
                bundleBytes,
              }).pipe(Effect.as(makeFlushResult(false, bundleBytes)));
            }),
          );
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.logWarning("Interrupted while uploading unified engine page recording to R2", {
                source: config.source,
                day: config.day,
                runId: config.runId,
                chunkSeq: config.chunkSeq,
                key,
                pages: uploadedPages,
                truncatedPages: uploadedTruncated,
                captureErrors: uploadedCaptureErrors,
                bundleBytes: expectedBytes,
              }).pipe(Effect.as(makeFlushResult(false, expectedBytes)))
            : Effect.logWarning("Failed to upload unified engine page recording to R2", {
                source: config.source,
                day: config.day,
                runId: config.runId,
                chunkSeq: config.chunkSeq,
                key,
                pages: uploadedPages,
                truncatedPages: uploadedTruncated,
                captureErrors: uploadedCaptureErrors,
                ...(sampleError !== null ? { sampleError } : undefined),
                bundleBytes: expectedBytes,
                cause: redactCredentials(Cause.pretty(cause), proxyUrl).slice(0, 300),
              }).pipe(Effect.as(makeFlushResult(false, expectedBytes))),
        ),
        Effect.ensuring(Effect.sync(release)),
      );
    });

  return {
    key,
    maxPageRawBytes,
    pageCount: () => pages,
    recordPage,
    flush,
    release,
  };
}

function wrapBodyStreamWithRecorder(params: {
  readonly inner: TransportRawBodyStream;
  readonly recorder: EngineChunkRecorder;
  readonly transport: TransportKind;
  readonly request: TransportFetchRequest;
  readonly response: TransportRawResponse;
  readonly fetchedAt: number;
}): TransportRawBodyStream {
  let recorded = false;
  let started = false;
  let overflowed = false;
  let collectedBytes = 0;
  const chunks: Uint8Array[] = [];

  return {
    readTextChunks: async (onChunk) => {
      started = true;

      try {
        const bytesRead = await params.inner.readTextChunks((chunk) => {
          try {
            if (!overflowed && chunk.length > 0) {
              const remaining = params.recorder.maxPageRawBytes - collectedBytes;

              if (remaining <= 0) {
                overflowed = true;
              } else {
                const encoded = encodeTextCapped(chunk, remaining, true);

                if (encoded.bytes.byteLength > 0) {
                  chunks.push(encoded.bytes);
                  collectedBytes += encoded.bytes.byteLength;
                }

                if (encoded.truncated) {
                  overflowed = true;
                }
              }
            }
          } catch {
            // Never interfere with the caller's stream consumer.
            overflowed = true;
          }

          onChunk(chunk);
        });

        recorded = true;
        const bodyBytes = collectedBytes > 0 ? concatBytes(chunks, collectedBytes) : EMPTY_BYTES;
        chunks.length = 0;

        params.recorder.recordPage({
          transport: params.transport,
          request: params.request,
          response: params.response,
          fetchedAt: params.fetchedAt,
          bodyBytes,
          truncated: params.response.truncated === true || overflowed,
        });

        return bytesRead;
      } catch (cause) {
        // Match non-streamed adapter failures: do not record a broken mid-stream read.
        recorded = true;
        chunks.length = 0;
        throw cause;
      }
    },

    cancel: async () => {
      chunks.length = 0;

      if (!recorded) {
        recorded = true;
        const is2xx = params.response.status >= 200 && params.response.status < 300;

        params.recorder.recordPage({
          transport: params.transport,
          request: params.request,
          response: params.response,
          fetchedAt: params.fetchedAt,
          bodyBytes: EMPTY_BYTES,
          truncated: started || is2xx || params.response.truncated === true,
        });
      }

      await params.inner.cancel();
    },
  };
}

export function wrapTransportsWithRecorder(
  transports: TransportRegistry,
  recorder: EngineChunkRecorder,
  now: () => number = () => Date.now(),
): TransportRegistry {
  const wrapped = new Map<TransportKind, TransportAdapter>();

  for (const [kind, adapter] of transports.adapters.entries()) {
    wrapped.set(kind, {
      kind: adapter.kind,
      name: adapter.name,
      send: (request) =>
        adapter.send(request).pipe(
          Effect.map((response) => {
            const fetchedAt = Math.floor(now());

            if (response.bodyStream !== undefined) {
              return {
                ...response,
                bodyStream: wrapBodyStreamWithRecorder({
                  inner: response.bodyStream,
                  recorder,
                  transport: adapter.kind,
                  request,
                  response,
                  fetchedAt,
                }),
              } satisfies TransportRawResponse;
            }

            let bodyBytes: Uint8Array;
            let encodedTruncated = false;

            if (response.rawBytes !== undefined) {
              bodyBytes = response.rawBytes;
            } else {
              const encoded = encodeTextCapped(response.body, recorder.maxPageRawBytes);
              bodyBytes = encoded.bytes;
              encodedTruncated = encoded.truncated;
            }

            recorder.recordPage({
              transport: adapter.kind,
              request,
              response,
              fetchedAt,
              bodyBytes,
              truncated: response.truncated === true || encodedTruncated,
            });

            return response;
          }),
        ),
    });
  }

  return { adapters: wrapped };
}
