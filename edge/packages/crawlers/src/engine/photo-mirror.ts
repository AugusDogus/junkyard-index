import { createHash } from "node:crypto";
import { Effect, Option } from "effect";
import { ENGINE_LIMITS } from "./limits.ts";
import type { PhotoMirrorRequest, PhotoMirrorResult } from "./public.ts";
import type { FetchLike } from "./transport.ts";

export interface PhotoMirrorPreserveOptions {
  readonly timeoutMs?: number | undefined;
}

export interface EnginePhotoMirror {
  readonly preserve: (
    request: PhotoMirrorRequest,
    month: string,
    options?: PhotoMirrorPreserveOptions,
  ) => Effect.Effect<PhotoMirrorResult, Error>;
}

const MIN_PHOTO_BYTES = 100;
const MAX_PHOTO_BYTES = 4_000_000;
const PHOTO_MONTH_RE = /^\d{4}-(?:0[1-9]|1[0-2])$/u;

const MIRRORED_PHOTO_URL_RE =
  /^(?:https:\/\/[^/]+)?\/api\/inventory-photos\/m\/(\d{4}-(?:0[1-9]|1[0-2]))\/([a-f0-9]{64})$/u;

const LEGACY_PERMANENT_PHOTO_URL_RE =
  /^(?:https:\/\/[^/]+)?\/api\/inventory-photos\/([a-f0-9]{64})$/u;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRY_DELAYS_MS = [250, 750] as const;
const DEFAULT_RETENTION_DAYS = 150;
const DAY_MS = 24 * 60 * 60 * 1_000;

export const MIRRORED_PHOTO_REUSE_MAX_MONTH_DELTA = 2;
export const MIRRORED_PHOTO_FALLBACK_MAX_MONTH_DELTA = 3;

class PhotoMirrorHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "PhotoMirrorHttpError";
    this.status = status;
  }
}

class PhotoMirrorContentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PhotoMirrorContentError";
  }
}

/**
 * Returns true when a photo-mirror error indicates a timeout, network/transport
 * failure, or transient server error (rather than a single bad image payload or
 * non-retryable 4xx response) and should count toward the per-yard circuit breaker.
 */
export function isPhotoMirrorTransportError(cause: Error): boolean {
  if (cause instanceof PhotoMirrorContentError) return false;

  if (cause instanceof PhotoMirrorHttpError) {
    return cause.status >= 500 || cause.status === 429;
  }

  return true;
}

export function formatUtcMonth(timestampMs: number): string {
  const iso = new Date(timestampMs).toISOString().slice(0, 7);

  if (!PHOTO_MONTH_RE.test(iso)) {
    throw new Error(`Invalid UTC month derived from timestamp ${timestampMs}.`);
  }

  return iso;
}

export function parseMirroredPhotoUrl(
  imageUrl: string | null | undefined,
): { readonly month: string; readonly hash: string; readonly r2Key: string } | null {
  if (imageUrl === null || imageUrl === undefined) return null;
  const match = MIRRORED_PHOTO_URL_RE.exec(imageUrl.trim());

  if (match === null || match[1] === undefined || match[2] === undefined) return null;

  return {
    month: match[1],
    hash: match[2],
    r2Key: `mirrored-photos/${match[1]}/${match[2]}`,
  };
}

export function utcMonthDelta(fromMonth: string, toMonth: string): number {
  const fromYear = Number(fromMonth.slice(0, 4));
  const fromM = Number(fromMonth.slice(5, 7));
  const toYear = Number(toMonth.slice(0, 4));
  const toM = Number(toMonth.slice(5, 7));

  return (toYear - fromYear) * 12 + (toM - fromM);
}

export type MirroredPhotoReuseDecision =
  | { readonly kind: "reuse"; readonly imageUrl: string }
  | { readonly kind: "recopy"; readonly priorImageUrl: string }
  | { readonly kind: "first-copy" };

/**
 * Decides whether a vehicle's prior mirrored photo can be reused (permanent
 * legacy `/api/inventory-photos/<sha256>` objects in `donor-photos/`, or
 * month-bucketed `/api/inventory-photos/m/YYYY-MM/<sha256>` in the current UTC
 * month or either of the 2 preceding UTC months: delta 0, 1, or 2), needs a
 * safe re-copy under the current UTC month (delta 3, keeping the old URL on
 * failure because its worst-case age is <= 123 days < 150-day R2 expiry), or
 * must fail closed to null on failure (first copy or delta >= 4 where the old
 * R2 object may already have expired).
 */
export function classifyMirroredPhotoReuse(
  priorImageUrl: string | null | undefined,
  currentMonth: string,
): MirroredPhotoReuseDecision {
  if (priorImageUrl === null || priorImageUrl === undefined) {
    return { kind: "first-copy" };
  }

  const trimmed = priorImageUrl.trim();

  if (LEGACY_PERMANENT_PHOTO_URL_RE.test(trimmed)) {
    return { kind: "reuse", imageUrl: trimmed };
  }

  const parsed = parseMirroredPhotoUrl(trimmed);

  if (parsed === null) {
    return { kind: "first-copy" };
  }

  const delta = utcMonthDelta(parsed.month, currentMonth);

  if (delta >= 0 && delta <= MIRRORED_PHOTO_REUSE_MAX_MONTH_DELTA) {
    return { kind: "reuse", imageUrl: trimmed };
  }

  if (
    delta > MIRRORED_PHOTO_REUSE_MAX_MONTH_DELTA &&
    delta <= MIRRORED_PHOTO_FALLBACK_MAX_MONTH_DELTA
  ) {
    return { kind: "recopy", priorImageUrl: trimmed };
  }

  return { kind: "first-copy" };
}

function sha256Hex(input: Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function detectImageType(bytes: Uint8Array): "image/jpeg" | "image/png" | null {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  return null;
}

function normalizeAppOrigin(raw: string): string {
  const parsed = URL.parse(raw);

  if (
    parsed === null ||
    parsed.protocol !== "https:" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.pathname !== "/" ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new Error(`Invalid photo appOrigin "${raw}"; expected bare HTTPS origin.`);
  }

  return parsed.origin;
}

function assertValidMonth(month: string): void {
  if (!PHOTO_MONTH_RE.test(month)) {
    throw new Error(`Invalid mirrored photo month "${month}"; expected YYYY-MM.`);
  }
}

function resolveTimeoutMs(
  configuredMs: number | undefined,
  options: PhotoMirrorPreserveOptions | undefined,
): number {
  return Math.max(
    1,
    Math.min(
      configuredMs ?? ENGINE_LIMITS.photoMirrorTimeoutMs,
      options?.timeoutMs ?? ENGINE_LIMITS.photoMirrorTimeoutMs,
    ),
  );
}

async function readPhotoBytesBounded(
  response: Response,
  signal: AbortSignal,
  sourceUrl: string,
): Promise<
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "oversized"; readonly detail: string }
> {
  if (response.body === null) {
    if (signal.aborted) throw new Error(`Photo download timed out for ${sourceUrl}.`);
    const buf = new Uint8Array(await response.arrayBuffer());

    return buf.byteLength > MAX_PHOTO_BYTES
      ? { kind: "oversized", detail: `Body size ${buf.byteLength} B > ${MAX_PHOTO_BYTES} B.` }
      : { kind: "ok", bytes: buf };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | null = null;

  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(new Error(`Photo download timed out for ${sourceUrl}.`));
      void reader.cancel().catch(() => {});
    };

    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    for (;;) {
      const step = await Promise.race([reader.read(), aborted]);

      if (step.done) break;
      total += step.value.byteLength;

      if (total > MAX_PHOTO_BYTES) {
        await reader.cancel().catch(() => {});

        return { kind: "oversized", detail: `Body size ${total} B > ${MAX_PHOTO_BYTES} B.` };
      }

      chunks.push(step.value);
    }

    return { kind: "ok", bytes: new Uint8Array(Buffer.concat(chunks)) };
  } finally {
    if (onAbort !== null) signal.removeEventListener("abort", onAbort);
  }
}

async function downloadPhotoBytes(
  sourceUrl: string,
  fetchImpl: FetchLike,
  signal: AbortSignal,
): Promise<
  | {
      readonly kind: "ok";
      readonly bytes: Uint8Array;
      readonly contentType: "image/jpeg" | "image/png";
    }
  | { readonly kind: "missing" }
  | { readonly kind: "oversized"; readonly detail: string }
> {
  let url = sourceUrl;
  let response: Response | null = null;

  for (let hop = 0; hop <= 5; hop += 1) {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        "user-agent": "JunkyardIndex/1.0",
        accept: "image/jpeg,image/png,image/*;q=0.8",
      },
    });

    if (!REDIRECTS.has(res.status)) {
      response = res;
      break;
    }

    const loc = res.headers.get("location");
    await res.body?.cancel().catch(() => {});

    if (loc === null || hop === 5) {
      throw new Error(`Photo redirect failed from ${url} (HTTP ${res.status}).`);
    }

    url = new URL(loc, url).href;
  }

  if (response === null) throw new Error(`No response fetching photo ${sourceUrl}.`);

  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel().catch(() => {});

    return { kind: "missing" };
  }

  if (response.status < 200 || response.status >= 300 || response.status === 206) {
    await response.body?.cancel().catch(() => {});
    throw new PhotoMirrorHttpError(
      `Photo download returned HTTP ${response.status} for ${sourceUrl}.`,
      response.status,
    );
  }

  const contentLength = response.headers.get("content-length");

  if (contentLength !== null && /^\d+$/u.test(contentLength.trim())) {
    const declared = Number(contentLength.trim());

    if (declared > MAX_PHOTO_BYTES) {
      await response.body?.cancel().catch(() => {});

      return { kind: "oversized", detail: `Declared size ${declared} B > ${MAX_PHOTO_BYTES} B.` };
    }
  }

  const read = await readPhotoBytesBounded(response, signal, sourceUrl);

  if (read.kind === "oversized") return read;

  const buf = read.bytes;

  if (buf.byteLength === 0) return { kind: "missing" };

  if (buf.byteLength < MIN_PHOTO_BYTES) {
    throw new PhotoMirrorContentError(
      `Photo payload too small (${buf.byteLength} B < ${MIN_PHOTO_BYTES} B) for ${sourceUrl}.`,
    );
  }

  const contentType = detectImageType(buf);

  if (contentType === null) {
    throw new PhotoMirrorContentError(
      `Unsupported photo format for ${sourceUrl} (expected JPEG or PNG).`,
    );
  }

  return { kind: "ok", bytes: buf, contentType };
}

function runTimedPhotoTask(
  sourceUrl: string,
  timeoutMs: number,
  task: (signal: AbortSignal) => Promise<PhotoMirrorResult>,
): Effect.Effect<PhotoMirrorResult, Error> {
  return Effect.gen(function* () {
    const controller = new AbortController();
    const handle = setTimeout(() => controller.abort(), timeoutMs);

    const res = yield* Effect.tryPromise({
      try: () => task(controller.signal),
      catch: (cause) =>
        controller.signal.aborted
          ? new Error(`Photo mirror timed out after ${timeoutMs} ms for ${sourceUrl}.`)
          : cause instanceof Error
            ? cause
            : new Error(String(cause)),
    }).pipe(
      Effect.timeoutOption(timeoutMs),
      Effect.ensuring(
        Effect.sync(() => {
          clearTimeout(handle);
          controller.abort();
        }),
      ),
    );

    return Option.isSome(res)
      ? res.value
      : yield* Effect.fail(
          new Error(`Photo mirror timed out after ${timeoutMs} ms for ${sourceUrl}.`),
        );
  });
}

/**
 * R2-backed photo mirror writing directly to `/internal/mirrored-photos/:YYYY-MM/:hash`
 * (R2 key `mirrored-photos/YYYY-MM/<hash>`, expired by R2 lifecycle after 150 days).
 * Uses no extra reference endpoint or table; reuse across runs is driven by `priorRun`.
 */
export function createRemoteR2PhotoMirror(input: {
  readonly apiOrigin: string;
  readonly internalToken: string;
  readonly appOrigin: string;
  readonly fetchImpl?: FetchLike | undefined;
  readonly delayFn?: ((ms: number) => Promise<void>) | undefined;
  readonly timeoutMs?: number | undefined;
}): EnginePhotoMirror {
  const apiBase = input.apiOrigin.replace(/\/+$/u, "");
  const appOrigin = normalizeAppOrigin(input.appOrigin);
  const send = input.fetchImpl ?? globalThis.fetch;
  const delay = input.delayFn ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  const putWithRetry = async (
    target: string,
    init: RequestInit,
    signal: AbortSignal,
    label: string,
  ): Promise<void> => {
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      if (signal.aborted) throw new Error(`${label} timed out.`);

      let res: Response;

      try {
        res = await send(target, { ...init, signal });
      } catch (cause) {
        const wait = RETRY_DELAYS_MS[attempt];

        if (wait !== undefined && !signal.aborted) {
          await delay(wait);
          continue;
        }

        throw cause;
      }

      if (res.ok) {
        await res.body?.cancel().catch(() => {});

        return;
      }

      await res.body?.cancel().catch(() => {});

      const wait = RETRY_DELAYS_MS[attempt];

      if (wait !== undefined && !signal.aborted && TRANSIENT_STATUS.has(res.status)) {
        await delay(wait);
        continue;
      }

      throw new PhotoMirrorHttpError(`${label} failed with HTTP ${res.status}.`, res.status);
    }

    throw new Error(`${label} exhausted retries.`);
  };

  return {
    preserve: (req, month, options) =>
      runTimedPhotoTask(
        req.sourceUrl,
        resolveTimeoutMs(input.timeoutMs, options),
        async (signal) => {
          assertValidMonth(month);
          const downloaded = await downloadPhotoBytes(req.sourceUrl, send, signal);

          if (downloaded.kind !== "ok") return downloaded;

          const hash = sha256Hex(downloaded.bytes);

          await putWithRetry(
            `${apiBase}/internal/mirrored-photos/${month}/${hash}`,
            {
              method: "PUT",
              headers: {
                authorization: `Bearer ${input.internalToken}`,
                "content-type": downloaded.contentType,
              },
              body: new Uint8Array(downloaded.bytes),
            },
            signal,
            `Mirrored photo write ${month}/${hash}`,
          );

          return {
            kind: "preserved" as const,
            imageUrl: `${appOrigin}/api/inventory-photos/m/${month}/${hash}`,
          };
        },
      ),
  };
}

/** Deterministic in-memory photo mirror with simulated R2 150-day expiry for offline tests. */
export function createInMemoryPhotoMirror(input: {
  readonly appOrigin?: string | undefined;
  readonly fetchImpl: FetchLike;
  readonly now?: (() => number) | undefined;
  readonly retentionDays?: number | undefined;
  readonly timeoutMs?: number | undefined;
}): EnginePhotoMirror & {
  readonly downloadCount: () => number;
  readonly savedKeys: () => readonly string[];
  readonly isAliveInR2: (imageUrl: string, atMs: number) => boolean;
} {
  const appOrigin = normalizeAppOrigin(input.appOrigin ?? "https://junkyardindex.com");
  const now = input.now ?? (() => Date.now());
  const retentionMs = (input.retentionDays ?? DEFAULT_RETENTION_DAYS) * DAY_MS;
  const blobs = new Map<string, { readonly bytes: Uint8Array; readonly createdAtMs: number }>();
  let downloads = 0;

  return {
    downloadCount: () => downloads,
    savedKeys: () => [...blobs.keys()].sort(),
    isAliveInR2: (imageUrl, atMs) => {
      const parsed = parseMirroredPhotoUrl(imageUrl);

      if (parsed === null) return false;
      const entry = blobs.get(parsed.r2Key);

      if (entry === undefined) return false;

      return atMs >= entry.createdAtMs && atMs - entry.createdAtMs < retentionMs;
    },
    preserve: (req, month, options) =>
      runTimedPhotoTask(
        req.sourceUrl,
        resolveTimeoutMs(input.timeoutMs, options),
        async (signal) => {
          assertValidMonth(month);
          downloads += 1;
          const downloaded = await downloadPhotoBytes(req.sourceUrl, input.fetchImpl, signal);

          if (downloaded.kind !== "ok") return downloaded;

          const hash = sha256Hex(downloaded.bytes);
          const key = `mirrored-photos/${month}/${hash}`;

          if (!blobs.has(key)) {
            blobs.set(key, { bytes: downloaded.bytes, createdAtMs: now() });
          }

          return {
            kind: "preserved" as const,
            imageUrl: `${appOrigin}/api/inventory-photos/m/${month}/${hash}`,
          };
        },
      ),
  };
}
