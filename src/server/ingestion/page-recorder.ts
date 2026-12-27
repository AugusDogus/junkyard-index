import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { IngestionProxy } from "./ingestion-proxy";

export const WORKER_MAX_PAGE_RAW_BYTES = 4 * 1024 * 1024;
export const WORKER_MAX_BUNDLE_COMPRESSED_BYTES = 6 * 1024 * 1024;
export const CONTAINER_MAX_PAGE_RAW_BYTES = 55 * 1024 * 1024;
export const CONTAINER_MAX_BUNDLE_COMPRESSED_BYTES = 16 * 1024 * 1024;
export const MAX_RECORDED_REQUEST_BODY_BYTES = 64 * 1024;
export const DEFAULT_RECORDING_UPLOAD_TIMEOUT_MS = 10_000;
const FRAME_HEADROOM = 128 * 1024;
const EMPTY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const REDACTED_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
]);
const SENSITIVE_FIELD_RE =
  /(?:^|[_-])(?:pass(?:word|wd)?|secret|token|api_?key|key|auth(?:orization)?|cookie|proxy(?:_url)?)$/u;
const INTERNAL_HOSTS = new Set([
  "ingestion-http-runner",
  "container",
  "api.cloudflare.com",
]);
const INTERNAL_SUFFIXES = [
  ".hyperbrowser.ai",
  ".onkernel.com",
  ".browserbase.com",
  ".sentry.io",
  ".upstash.io",
  ".turso.io",
  ".vercel-storage.com",
];
const enc = new TextEncoder(),
  utf8Fatal = new TextDecoder("utf-8", { fatal: true });
const EMPTY_REQ: RequestCapture = {
  contentType: null,
  body: null,
  truncated: false,
  sha256: null,
};

export type RecordingTransport = "http" | "browser" | "curl";
export interface RecordedPageHeader {
  readonly version: 1;
  readonly seq: number;
  readonly source: string;
  readonly day: string;
  readonly runId: string;
  readonly chunkSeq: number;
  readonly transport: RecordingTransport;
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
export interface DecodedRecordedPage {
  readonly header: RecordedPageHeader;
  readonly body: Uint8Array;
}
export interface RecordingsR2Bucket {
  put(
    key: string,
    value: Uint8Array | ArrayBuffer | string,
    options?: {
      readonly httpMetadata?: { readonly contentType?: string };
      readonly customMetadata?: Record<string, string>;
    },
  ): Promise<unknown>;
}
export interface ChunkRecordingSink {
  readonly upload: (
    key: string,
    bytes: Uint8Array,
    meta: Record<string, string>,
    timeoutMs: number,
  ) => Promise<void>;
}
export interface ChunkRecorderConfig {
  readonly source: string;
  readonly day: string;
  readonly runId: string;
  readonly chunkSeq: number;
  readonly sink: ChunkRecordingSink;
  readonly maxPageRawBytes?: number;
  readonly maxBundleCompressedBytes?: number;
  readonly uploadTimeoutMs?: number;
  readonly drainTimeoutMs?: number;
  readonly skipOrigins?: readonly string[];
  readonly onWarning?: (message: string) => void;
}
export interface CapturedPageInput {
  readonly transport: RecordingTransport;
  readonly method?: string;
  readonly url: string;
  readonly finalUrl?: string;
  readonly status: number;
  readonly fetchedAt?: number;
  readonly headers?:
    | Headers
    | ReadonlyArray<readonly [string, string]>
    | Readonly<Record<string, string>>;
  readonly requestContentType?: string | null;
  readonly requestBody?:
    | string
    | Uint8Array
    | ArrayBuffer
    | URLSearchParams
    | FormData
    | Blob
    | null;
  readonly body?: Uint8Array | string | ReadableStream<Uint8Array> | null;
  readonly proxyUrl?: string;
}
interface RequestCapture {
  readonly contentType: string | null;
  readonly body: string | null;
  readonly truncated: boolean;
  readonly sha256: string | null;
}

export function buildRecordingChunkKey(meta: {
  readonly day: string;
  readonly source: string;
  readonly runId: string;
  readonly chunkSeq: number;
}): string {
  const safeRun =
    meta.runId.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 128) || "run";
  return `recordings/v1/${meta.day}/${meta.source}/${safeRun}/chunk-${String(Math.max(1, Math.floor(meta.chunkSeq))).padStart(4, "0")}.rec`;
}

const redact = (v: string, proxy?: string) => {
  const step1 = proxy ? IngestionProxy.redact(v, proxy) : v;
  const envProxy = IngestionProxy.fromEnv();
  return envProxy
    ? IngestionProxy.redact(step1, envProxy)
    : proxy
      ? step1
      : IngestionProxy.redact(step1);
};
const isSensitiveKey = (k: string) =>
  SENSITIVE_FIELD_RE.test(
    k.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase(),
  );
const originOf = (u?: string) => {
  try {
    return u?.trim() ? new URL(u.trim()).origin.toLowerCase() : null;
  } catch {
    return null;
  }
};
const urlOf = (i: Parameters<typeof fetch>[0]) =>
  typeof i === "string" ? i : i instanceof URL ? i.toString() : i.url;
const proxyOf = (i?: Parameters<typeof fetch>[1]) =>
  i &&
  typeof i === "object" &&
  "proxy" in i &&
  typeof (i as { proxy?: unknown }).proxy === "string"
    ? (i as { proxy: string }).proxy
    : undefined;

function redactJson(val: unknown, proxy?: string): unknown {
  if (typeof val === "string") return redact(val, proxy);
  if (Array.isArray(val)) return val.map((item) => redactJson(item, proxy));
  if (val && typeof val === "object")
    return Object.fromEntries(
      Object.entries(val).map(([k, v]) => [
        k,
        isSensitiveKey(k) ? "[REDACTED]" : redactJson(v, proxy),
      ]),
    );
  return val;
}
function redactTextBody(
  raw: string,
  ct: string | null,
  proxy?: string,
): string {
  const lower = ct?.toLowerCase() ?? "",
    trimmed = raw.trimStart();
  if (
    lower.includes("json") ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[")
  ) {
    try {
      return JSON.stringify(redactJson(JSON.parse(raw), proxy));
    } catch {
      /* plain text */
    }
  }
  if (lower.includes("application/x-www-form-urlencoded")) {
    const out = new URLSearchParams();
    new URLSearchParams(raw).forEach((v, k) =>
      out.append(k, isSensitiveKey(k) ? "[REDACTED]" : redact(v, proxy)),
    );
    return out.toString();
  }
  return redact(raw, proxy);
}
function packReq(
  bytes: Uint8Array,
  ct: string | null,
  text: string | null,
): RequestCapture {
  const sha256 = createHash("sha256").update(bytes).digest("hex"),
    truncated = bytes.byteLength > MAX_RECORDED_REQUEST_BODY_BYTES;
  const kept = truncated
    ? bytes.subarray(0, MAX_RECORDED_REQUEST_BODY_BYTES)
    : bytes;
  return {
    contentType: ct,
    body:
      text !== null
        ? truncated
          ? new TextDecoder().decode(kept)
          : text
        : `base64:${Buffer.from(kept.buffer, kept.byteOffset, kept.byteLength).toString("base64")}`,
    truncated,
    sha256,
  };
}

async function captureReqBody(
  body:
    | CapturedPageInput["requestBody"]
    | ReadableStream<Uint8Array>
    | ArrayBufferView
    | undefined,
  ct: string | null,
  proxy?: string,
): Promise<RequestCapture> {
  if (body === undefined || body === null)
    return { ...EMPTY_REQ, contentType: ct };
  if (typeof body === "string") {
    const clean = redactTextBody(body, ct, proxy);
    return packReq(enc.encode(clean), ct, clean);
  }
  if (body instanceof URLSearchParams) {
    const eff = ct ?? "application/x-www-form-urlencoded;charset=UTF-8",
      clean = redactTextBody(body.toString(), eff, proxy);
    return packReq(enc.encode(clean), eff, clean);
  }
  if (body instanceof FormData) {
    const p = new URLSearchParams();
    body.forEach((v, k) =>
      p.append(
        k,
        isSensitiveKey(k)
          ? "[REDACTED]"
          : typeof v === "string"
            ? redact(v, proxy)
            : `[File:${v.name}:${v.size}]`,
      ),
    );
    return packReq(
      enc.encode(p.toString()),
      ct ?? "multipart/form-data",
      p.toString(),
    );
  }
  const eff = body instanceof Blob ? (ct ?? (body.type || null)) : ct;
  let raw: Uint8Array;
  if (body instanceof Blob) raw = new Uint8Array(await body.arrayBuffer());
  else if (body instanceof ArrayBuffer) raw = new Uint8Array(body);
  else if (ArrayBuffer.isView(body))
    raw = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  else {
    const r = body.getReader(),
      parts: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await r.read();
        if (done) break;
        if (value?.byteLength) {
          parts.push(value);
          total += value.byteLength;
          if (total > MAX_RECORDED_REQUEST_BODY_BYTES * 4) {
            await r.cancel().catch(() => {});
            break;
          }
        }
      }
    } finally {
      r.releaseLock();
    }
    raw = concatBytes(parts, total);
  }
  try {
    const text = utf8Fatal.decode(raw);
    if (!text.includes("\0")) {
      const clean = redactTextBody(text, eff, proxy);
      return packReq(enc.encode(clean), eff, clean);
    }
  } catch {
    /* binary */
  }
  return packReq(raw, eff, null);
}

export function sanitizeRecordedHeaders(
  headers: CapturedPageInput["headers"],
  proxy?: string,
) {
  const entries: Array<readonly [string, string]> =
    headers instanceof Headers
      ? [...headers.entries()]
      : Array.isArray(headers)
        ? [...headers]
        : headers
          ? Object.entries(headers)
          : [];
  const out: Record<string, string> = {};
  let contentType: string | null = null,
    cfCacheStatus: string | null = null,
    ageSeconds: number | null = null;
  for (const [rk, rv] of entries) {
    const k = rk.toLowerCase().trim();
    if (!k || REDACTED_HEADERS.has(k)) continue;
    const v = redact(rv, proxy);
    out[k] = k in out ? `${out[k]}, ${v}` : v;
    if (k === "content-type" && !contentType) contentType = v.trim() || null;
    else if (k === "cf-cache-status" && !cfCacheStatus)
      cfCacheStatus = v.trim() || null;
    else if (k === "age" && ageSeconds === null && /^\d+$/u.test(v.trim()))
      ageSeconds = Number(v.trim());
  }
  return { headers: out, contentType, cfCacheStatus, ageSeconds };
}

export function shouldSkipRecordingUrl(
  rawUrl: string,
  skipOrigins?: readonly string[],
): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return true;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return true;
  const host = u.hostname.toLowerCase(),
    orig = u.origin.toLowerCase();
  return (
    INTERNAL_HOSTS.has(host) ||
    INTERNAL_SUFFIXES.some((s) => host.endsWith(s)) ||
    Boolean(skipOrigins?.includes(orig)) ||
    orig === originOf(process.env.INGESTION_RECORDINGS_URL) ||
    orig === originOf(process.env.DONOR_PHOTO_MIRROR_URL)
  );
}

function concatBytes(
  chunks: readonly Uint8Array[],
  total: number,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(total);
  for (let off = 0, i = 0; i < chunks.length; i += 1) {
    const c = chunks[i];
    if (c) {
      out.set(c, off);
      off += c.byteLength;
    }
  }
  return out;
}

export function decodeRecordingBundle(
  bytes: Uint8Array,
): DecodedRecordedPage[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    dec = new TextDecoder(),
    out: DecodedRecordedPage[] = [];
  for (let off = 0; off < bytes.byteLength; ) {
    if (off + 4 > bytes.byteLength)
      throw new Error("Truncated recording frame header length");
    const hLen = view.getUint32(off, false);
    off += 4;
    if (off + hLen + 4 > bytes.byteLength)
      throw new Error("Truncated recording frame header");
    const header = JSON.parse(
      dec.decode(bytes.subarray(off, off + hLen)),
    ) as RecordedPageHeader;
    off += hLen;
    const bLen = view.getUint32(off, false);
    off += 4;
    if (off + bLen > bytes.byteLength)
      throw new Error("Truncated recording frame body");
    out.push({
      header,
      body:
        bLen === 0
          ? new Uint8Array(0)
          : new Uint8Array(gunzipSync(bytes.subarray(off, off + bLen))),
    });
    off += bLen;
  }
  return out;
}

export class ChunkRecorder {
  readonly key: string;
  private readonly cfg: {
    readonly source: string;
    readonly day: string;
    readonly runId: string;
    readonly chunkSeq: number;
    readonly sink: ChunkRecordingSink;
    readonly maxPageRawBytes: number;
    readonly maxBundleCompressedBytes: number;
    readonly uploadTimeoutMs: number;
    readonly drainTimeoutMs: number;
    readonly skipOrigins: readonly string[];
    readonly onWarning: (m: string) => void;
  };
  private readonly frames: Uint8Array[] = [];
  private readonly pending = new Set<Promise<void>>();
  private readonly readers = new Set<ReadableStreamDefaultReader<Uint8Array>>();
  private seq = 0;
  private pages = 0;
  private truncatedPages = 0;
  private committed = 0;
  private inFlight = 0;
  private warned = false;
  private closed = false;

  constructor(c: ChunkRecorderConfig) {
    this.cfg = {
      source: c.source,
      day: c.day,
      runId: c.runId,
      chunkSeq: c.chunkSeq,
      sink: c.sink,
      maxPageRawBytes: c.maxPageRawBytes ?? CONTAINER_MAX_PAGE_RAW_BYTES,
      maxBundleCompressedBytes:
        c.maxBundleCompressedBytes ?? CONTAINER_MAX_BUNDLE_COMPRESSED_BYTES,
      uploadTimeoutMs: c.uploadTimeoutMs ?? DEFAULT_RECORDING_UPLOAD_TIMEOUT_MS,
      drainTimeoutMs: c.drainTimeoutMs ?? 3_000,
      skipOrigins: (c.skipOrigins ?? [])
        .map(originOf)
        .filter((o): o is string => o !== null),
      onWarning: c.onWarning ?? ((m) => console.warn(`[page-recorder] ${m}`)),
    };
    this.key = buildRecordingChunkKey(this.cfg);
  }

  private warnOnce(msg: string) {
    if (!this.warned) {
      this.warned = true;
      try {
        this.cfg.onWarning(redact(msg));
      } catch {
        /* ignore */
      }
    }
  }

  recordCapturedPage(
    input: CapturedPageInput,
    preReq?: Promise<RequestCapture>,
  ): void {
    if (this.closed || shouldSkipRecordingUrl(input.url, this.cfg.skipOrigins))
      return;
    try {
      const seq = ++this.seq,
        sanitized = sanitizeRecordedHeaders(input.headers, input.proxyUrl);
      const reqPromise =
        preReq ??
        captureReqBody(
          input.requestBody,
          input.requestContentType ?? null,
          input.proxyUrl,
        );
      const task = this.captureFrame(seq, input, sanitized, reqPromise)
        .catch((e) =>
          this.warnOnce(
            `Recording failed for ${this.cfg.source}: ${e instanceof Error ? e.message : String(e)}`,
          ),
        )
        .finally(() => this.pending.delete(task));
      this.pending.add(task);
    } catch (e) {
      this.warnOnce(
        `Failed to enqueue page recording: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  private async captureFrame(
    seq: number,
    input: CapturedPageInput,
    sanitized: ReturnType<typeof sanitizeRecordedHeaders>,
    reqPromise: Promise<RequestCapture>,
  ): Promise<void> {
    const req = await reqPromise.catch(() => EMPTY_REQ),
      gzChunks: Uint8Array[] = [];
    let gzLen = 0,
      rawBytes = 0,
      truncated = false,
      sha256 = EMPTY_SHA256;
    const budget = this.cfg.maxBundleCompressedBytes - FRAME_HEADROOM,
      body = input.body ?? null;
    try {
      if (body !== null) {
        const cs = new CompressionStream("gzip"),
          w = cs.writable.getWriter(),
          r = cs.readable.getReader(),
          h = createHash("sha256");
        const drain = (async () => {
          try {
            while (true) {
              const { done, value } = await r.read();
              if (done) break;
              if (value?.byteLength) {
                gzChunks.push(value);
                gzLen += value.byteLength;
                this.inFlight += value.byteLength;
              }
            }
          } finally {
            r.releaseLock();
          }
        })();
        const push = async (c: Uint8Array) => {
          if (
            this.closed ||
            rawBytes >= this.cfg.maxPageRawBytes ||
            this.committed + this.inFlight >= budget
          ) {
            truncated = true;
            return false;
          }
          const allowed = Math.min(
              c.byteLength,
              this.cfg.maxPageRawBytes - rawBytes,
            ),
            kept = allowed < c.byteLength ? c.subarray(0, allowed) : c;
          if (allowed < c.byteLength) truncated = true;
          h.update(kept);
          rawBytes += kept.byteLength;
          await w.write(new Uint8Array(kept));
          await Promise.resolve();
          if (truncated || this.committed + this.inFlight >= budget) {
            truncated = true;
            return false;
          }
          return true;
        };
        try {
          if (body instanceof ReadableStream) {
            const br = body.getReader();
            this.readers.add(br);
            try {
              while (true) {
                const { done, value } = await br.read();
                if (done) break;
                if (value?.byteLength && !(await push(value))) {
                  await br.cancel().catch(() => {});
                  break;
                }
              }
            } finally {
              this.readers.delete(br);
              br.releaseLock();
            }
          } else {
            const bytes = typeof body === "string" ? enc.encode(body) : body;
            for (let o = 0; o < bytes.byteLength; o += 65_536)
              if (
                !(await push(
                  bytes.subarray(o, Math.min(bytes.byteLength, o + 65_536)),
                ))
              )
                break;
          }
        } finally {
          await w.close().catch(() => {});
          await drain.catch(() => {});
        }
        sha256 = rawBytes === 0 ? EMPTY_SHA256 : h.digest("hex");
      }
      if (this.closed) return;
      const makeHeader = (trunc: boolean, sha: string, raw: number) =>
        enc.encode(
          JSON.stringify({
            version: 1,
            seq,
            source: this.cfg.source,
            day: this.cfg.day,
            runId: this.cfg.runId,
            chunkSeq: this.cfg.chunkSeq,
            transport: input.transport,
            method: (input.method ?? "GET").toUpperCase(),
            url: redact(input.url, input.proxyUrl),
            finalUrl: redact(input.finalUrl ?? input.url, input.proxyUrl),
            status: input.status,
            fetchedAt: input.fetchedAt ?? Date.now(),
            cfCacheStatus: sanitized.cfCacheStatus,
            ageSeconds: sanitized.ageSeconds,
            contentType: sanitized.contentType,
            headers: sanitized.headers,
            requestContentType: req.contentType,
            requestBody: req.body,
            requestBodyTruncated: req.truncated,
            requestBodySha256: req.sha256,
            rawBytes: raw,
            sha256: sha,
            truncated: trunc,
          } satisfies RecordedPageHeader),
        );
      let hBytes = makeHeader(truncated, sha256, rawBytes),
        bChunks = rawBytes === 0 ? [] : gzChunks,
        bLen = rawBytes === 0 ? 0 : gzLen;
      if (
        this.committed + 8 + hBytes.byteLength + bLen >
        this.cfg.maxBundleCompressedBytes
      ) {
        truncated = true;
        bChunks = [];
        bLen = 0;
        hBytes = makeHeader(true, EMPTY_SHA256, 0);
        if (
          this.committed + 8 + hBytes.byteLength >
          this.cfg.maxBundleCompressedBytes
        ) {
          this.truncatedPages += 1;
          return;
        }
      }
      const hLenBuf = new Uint8Array(4),
        bLenBuf = new Uint8Array(4);
      new DataView(hLenBuf.buffer).setUint32(0, hBytes.byteLength, false);
      new DataView(bLenBuf.buffer).setUint32(0, bLen, false);
      this.frames.push(hLenBuf, hBytes, bLenBuf, ...bChunks);
      this.committed += 8 + hBytes.byteLength + bLen;
      this.pages += 1;
      if (truncated) this.truncatedPages += 1;
    } finally {
      this.inFlight = Math.max(0, this.inFlight - gzLen);
    }
  }

  prepareRequest(
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): {
    readonly init: Parameters<typeof fetch>[1];
    readonly capture?: Promise<RequestCapture>;
  } {
    if (
      this.closed ||
      shouldSkipRecordingUrl(urlOf(input), this.cfg.skipOrigins)
    )
      return { init };
    try {
      const proxy = proxyOf(init),
        ct = new Headers(
          init?.headers ??
            (input instanceof Request ? input.headers : undefined),
        ).get("content-type");
      if (init?.body !== undefined && init?.body !== null) {
        if (init.body instanceof ReadableStream) {
          const [callerBody, recBody] = init.body.tee();
          return {
            init: { ...init, body: callerBody },
            capture: captureReqBody(recBody, ct, proxy),
          };
        }
        return { init, capture: captureReqBody(init.body, ct, proxy) };
      }
      if (input instanceof Request && input.body !== null)
        return {
          init,
          capture: input
            .clone()
            .arrayBuffer()
            .then((b) => captureReqBody(b, ct, proxy))
            .catch(() => ({ ...EMPTY_REQ, contentType: ct })),
        };
      return {
        init,
        capture: Promise.resolve({ ...EMPTY_REQ, contentType: ct }),
      };
    } catch {
      return { init };
    }
  }
  interceptResponse(
    input: Parameters<typeof fetch>[0],
    init: Parameters<typeof fetch>[1] | undefined,
    res: Response,
    fetchedAt: number,
    preReq?: Promise<RequestCapture>,
  ): Response {
    if (
      this.closed ||
      shouldSkipRecordingUrl(urlOf(input), this.cfg.skipOrigins)
    )
      return res;
    try {
      const base = {
        transport: "http" as const,
        method:
          init?.method ?? (input instanceof Request ? input.method : "GET"),
        url: urlOf(input),
        finalUrl: res.url || urlOf(input),
        status: res.status,
        fetchedAt,
        headers: res.headers,
        proxyUrl: proxyOf(init),
      };
      if (res.body === null || res.type === "opaqueredirect") {
        this.recordCapturedPage({ ...base, body: null }, preReq);
        return res;
      }
      const [callerStream, recStream] = res.body.tee();
      this.recordCapturedPage({ ...base, body: recStream }, preReq);
      const wrapped = new Response(callerStream, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
      try {
        Object.defineProperties(wrapped, {
          url: { value: res.url, enumerable: true, configurable: true },
          redirected: {
            value: res.redirected,
            enumerable: true,
            configurable: true,
          },
        });
      } catch {
        /* ignore */
      }
      return wrapped;
    } catch (e) {
      this.warnOnce(
        `Failed to intercept response: ${e instanceof Error ? e.message : String(e)}`,
      );
      return res;
    }
  }

  async finishAndUpload() {
    try {
      if (this.pending.size > 0) {
        let t: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled([...this.pending]),
          new Promise<void>((r) => {
            t = setTimeout(r, this.cfg.drainTimeoutMs);
          }),
        ]);
        if (t !== undefined) clearTimeout(t);
      }
      this.closed = true;
      for (const r of this.readers) await r.cancel().catch(() => {});
      if (this.pages === 0 || this.committed === 0)
        return {
          key: this.key,
          uploaded: false,
          pages: this.pages,
          truncatedPages: this.truncatedPages,
          bundleBytes: 0,
        };
      const bundle = concatBytes(this.frames, this.committed);
      this.frames.length = 0;
      const meta = {
        source: this.cfg.source,
        day: this.cfg.day,
        runId: this.cfg.runId,
        chunkSeq: String(this.cfg.chunkSeq),
        pages: String(this.pages),
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const up = Promise.resolve()
        .then(() =>
          recorderStorage.run(undefined, () =>
            this.cfg.sink.upload(
              this.key,
              bundle,
              meta,
              this.cfg.uploadTimeoutMs,
            ),
          ),
        )
        .then(
          () => ({ ok: true as const }),
          (e: unknown) => ({
            ok: false as const,
            error: e instanceof Error ? e.message : String(e),
          }),
        );
      up.catch(() => {});
      const out = await Promise.race([
        up,
        new Promise<{ readonly ok: false; readonly error: string }>((r) => {
          timer = setTimeout(
            () =>
              r({
                ok: false,
                error: `Recording upload timed out after ${this.cfg.uploadTimeoutMs}ms`,
              }),
            this.cfg.uploadTimeoutMs,
          );
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (!out.ok) {
        this.warnOnce(`Recording upload failed for ${this.key}: ${out.error}`);
        return {
          key: this.key,
          uploaded: false,
          pages: this.pages,
          truncatedPages: this.truncatedPages,
          bundleBytes: bundle.byteLength,
          error: out.error,
        };
      }
      return {
        key: this.key,
        uploaded: true,
        pages: this.pages,
        truncatedPages: this.truncatedPages,
        bundleBytes: bundle.byteLength,
      };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.warnOnce(`Recording flush failed for ${this.key}: ${error}`);
      return {
        key: this.key,
        uploaded: false,
        pages: this.pages,
        truncatedPages: this.truncatedPages,
        bundleBytes: 0,
        error,
      };
    } finally {
      this.frames.length = 0;
    }
  }
}

export const createR2BucketRecordingSink = (
  bucket: RecordingsR2Bucket,
): ChunkRecordingSink => ({
  upload: async (key, bytes, meta) => {
    await bucket.put(key, bytes, {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: meta,
    });
  },
});
export const createHttpRecordingSink = (opts: {
  readonly baseUrl: string;
  readonly secret: string;
  readonly fetchFn?: typeof fetch;
}): ChunkRecordingSink => {
  const base = opts.baseUrl.replace(/\/+$/u, ""),
    auth = `Bearer ${opts.secret}`,
    fn = opts.fetchFn ?? rawFetch ?? globalThis.fetch;
  return {
    upload: async (key, bytes, _m, ms) => {
      const res = await fn(`${base}/internal/recordings/${key}`, {
        method: "PUT",
        headers: {
          authorization: auth,
          "content-type": "application/octet-stream",
          "content-length": String(bytes.byteLength),
        },
        body: new Uint8Array(bytes),
        signal: AbortSignal.timeout(ms),
      });
      if (!res.ok)
        throw new Error(
          `Recording upload HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`,
        );
    },
  };
};
export async function withRequestChunkRecorder<T>(
  params: {
    readonly source: string;
    readonly day: string;
    readonly runId: string;
    readonly rawRecording: unknown;
    readonly secret?: string;
    readonly overrideSink?: ChunkRecordingSink;
  },
  fn: () => Promise<T>,
): Promise<T> {
  let recorder: ChunkRecorder | undefined;
  if (
    params.rawRecording &&
    typeof params.rawRecording === "object" &&
    (params.rawRecording as { enabled?: unknown }).enabled === true
  ) {
    const rawSeq = (params.rawRecording as { chunkSeq?: unknown }).chunkSeq,
      chunkSeq =
        typeof rawSeq === "number" && Number.isSafeInteger(rawSeq) && rawSeq > 0
          ? rawSeq
          : 1;
    const bucket = workerBucketStorage.getStore(),
      url = process.env.INGESTION_RECORDINGS_URL?.trim();
    const sink =
      params.overrideSink ??
      (bucket
        ? createR2BucketRecordingSink(bucket)
        : url && params.secret
          ? createHttpRecordingSink({ baseUrl: url, secret: params.secret })
          : undefined);
    if (sink)
      recorder = new ChunkRecorder({
        source: params.source,
        day: params.day,
        runId: params.runId,
        chunkSeq,
        sink,
        maxPageRawBytes: bucket
          ? WORKER_MAX_PAGE_RAW_BYTES
          : CONTAINER_MAX_PAGE_RAW_BYTES,
        maxBundleCompressedBytes: bucket
          ? WORKER_MAX_BUNDLE_COMPRESSED_BYTES
          : CONTAINER_MAX_BUNDLE_COMPRESSED_BYTES,
        skipOrigins: !bucket && url ? [url] : undefined,
      });
  }
  try {
    return await recorderStorage.run(recorder, fn);
  } finally {
    if (recorder) await recorder.finishAndUpload();
  }
}

const recorderStorage = new AsyncLocalStorage<ChunkRecorder | undefined>();
const workerBucketStorage = new AsyncLocalStorage<
  RecordingsR2Bucket | undefined
>();
export const runWithChunkRecorder = <T>(
  r: ChunkRecorder | undefined,
  fn: () => Promise<T>,
) => recorderStorage.run(r, fn);
export const runWithWorkerRecordingsBucket = <T>(
  b: RecordingsR2Bucket | undefined,
  fn: () => Promise<T>,
) => workerBucketStorage.run(b, fn);
export const recordCapturedPage = (input: CapturedPageInput): void => {
  recorderStorage.getStore()?.recordCapturedPage(input);
};
export const prepareRecordedFetch = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => recorderStorage.getStore()?.prepareRequest(input, init) ?? { init };
export const interceptRecordedResponse = (
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1] | undefined,
  res: Response,
  fetchedAt = Date.now(),
  preReq?: Promise<RequestCapture>,
) =>
  recorderStorage
    .getStore()
    ?.interceptResponse(input, init, res, fetchedAt, preReq) ?? res;
export type PageRecorderFetchLike = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => Promise<Response>;
export function wrapFetchWithPageRecorder(
  baseFetch: PageRecorderFetchLike,
): PageRecorderFetchLike {
  return async (input, init) => {
    const prep = prepareRecordedFetch(input, init);
    return interceptRecordedResponse(
      input,
      prep.init,
      await baseFetch(input, prep.init),
      Date.now(),
      prep.capture,
    );
  };
}
let rawFetch: typeof fetch | null = null,
  installed = false;
export function markPageRecorderFetchShimInstalled(
  original: typeof fetch,
): void {
  rawFetch ??= original;
  installed = true;
}
export function installPageRecorderFetchShim(): void {
  if (!installed) {
    installed = true;
    rawFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      wrapFetchWithPageRecorder(rawFetch),
      rawFetch,
    );
  }
}
