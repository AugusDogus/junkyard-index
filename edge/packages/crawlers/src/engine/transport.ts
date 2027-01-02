import { Data, Effect, Option, Result } from "effect";
import { ENGINE_LIMITS, type ResolvedEngineLimits } from "./limits.ts";
import type {
  OriginRateBudget,
  PageBody,
  PageRequest,
  SiteConfig,
  TransportKind,
  UserAgentProfile,
} from "./public.ts";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type HeaderRecord = Readonly<Record<string, string>>;

export type TransportFailure = Data.TaggedEnum<{
  readonly HttpError: { readonly status: number; readonly url: string; readonly detail: string };
  readonly RateLimited: {
    readonly url: string;
    readonly retryAfterMs: number | null;
    readonly challenge?: boolean | undefined;
    readonly detail: string;
    readonly httpStatus?: number | undefined;
  };
  readonly Challenge: {
    readonly url: string;
    readonly retryAfterMs: number | null;
    readonly detail: string;
  };
  readonly Timeout: { readonly url: string; readonly detail: string };
  readonly TruncatedBody: { readonly url: string; readonly detail: string };
  readonly ChunkWallBudgetExceeded: { readonly url: string; readonly detail: string };
  readonly NetworkError: { readonly url: string; readonly detail: string };
}>;

export const TransportFailure = Data.taggedEnum<TransportFailure>();

export interface TransportFetchRequest {
  readonly url: string;
  readonly method: "GET" | "POST" | "HEAD";
  readonly headers: HeaderRecord;
  readonly body?: string | undefined;
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
  readonly signal: AbortSignal;
  readonly followRedirects?: boolean | undefined;
  readonly allowCrossHostRedirect?: boolean | undefined;
  readonly allowedStatuses?: readonly number[] | undefined;
  readonly streamBody?: boolean | undefined;
  readonly binaryBody?: boolean | undefined;
}

export interface TransportRawBodyStream {
  readonly readTextChunks: (onChunk: (chunk: string) => void) => Promise<number>;
  readonly cancel: () => Promise<void>;
}

export interface TransportRawResponse {
  readonly status: number;
  readonly finalUrl: string;
  readonly headers: HeaderRecord;
  readonly setCookies?: readonly string[] | undefined;
  readonly body: string;
  readonly rawBytes?: Uint8Array | undefined;
  readonly bytes: number;
  readonly truncated?: boolean | undefined;
  readonly bodyStream?: TransportRawBodyStream | undefined;
}

class StreamTransportFailure extends Error {
  constructor(readonly failure: TransportFailure) {
    super(failure.detail);
  }
}

export interface TransportAdapter {
  readonly kind: TransportKind;
  readonly name: string;
  readonly send: (
    request: TransportFetchRequest,
  ) => Effect.Effect<TransportRawResponse, TransportFailure>;
}

export interface TransportRegistry {
  readonly adapters: ReadonlyMap<TransportKind, TransportAdapter>;
}

export interface ChunkTransportSession {
  readonly cookiesByOrigin: Map<string, Map<string, string>>;
  readonly formTokensByOrigin: Map<string, string>;
  readonly lastByLane: Map<string, number>;
  readonly chunkStartedAt: number;
  requestSeq: number;
  lastPhotoMirrorAt: number | null;
  bootstrapped: boolean;
}

class AdapterError {
  constructor(readonly failure: TransportFailure) {}
}

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";

const MIN_CHUNK_REQUEST_BUDGET_MS = 1_000;

const USER_AGENT_BY_PROFILE: Readonly<Record<UserAgentProfile, string>> = {
  browser: DEFAULT_UA,
  bot: "JunkyardIndex/1.0",
  "mozilla-minimal": "Mozilla/5.0",
  "weller-bot": "Mozilla/5.0 (compatible; JunkyardIndexBot/1.0)",
  "bot-compatible": "Mozilla/5.0 (compatible; JunkyardIndexBot/1.0)",
};

const resolveUserAgent = (site: SiteConfig, page?: PageRequest): string =>
  USER_AGENT_BY_PROFILE[page?.userAgentProfile ?? site.userAgentProfile ?? "browser"];

function withFreshCacheBust(rawUrl: string, paramName: string): string {
  const url = parseUrl(rawUrl);

  if (url === null) return rawUrl;
  const nonce = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  const trailing = new Set(["pagenum", "search"]);
  const entries = [...url.searchParams.entries()].filter(([k]) => k !== paramName);

  url.search = new URLSearchParams([
    ...entries.filter(([k]) => !trailing.has(k)),
    [paramName, nonce],
    ...entries.filter(([k]) => trailing.has(k)),
  ]).toString();

  return url.href;
}

const SENSITIVE_HEADERS = new Set(["authorization", "proxy-authorization", "x-api-key", "cookie"]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

const ACCEPT_BY_MIME: Record<PageRequest["expectedMime"], string> = {
  "application/json": "application/json, text/plain, */*",
  "application/pdf": "application/pdf",
  "text/csv": "text/csv",
  "image/*": "image/*,*/*;q=0.8",
  "text/html": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "application/xml": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
};

const httpErr = (status: number, url: string, detail: string) =>
  TransportFailure.HttpError({ status, url, detail });

const timeoutErr = (url: string, detail: string) => TransportFailure.Timeout({ url, detail });

const netErr = (url: string, detail: string) => TransportFailure.NetworkError({ url, detail });

const splitSetCookies = (raw: string | null): readonly string[] =>
  raw !== null ? raw.split(/,(?=\s*[^;=,\s]+=)/) : [];

const getHeader = (headers: HeaderRecord, target: string): string | null =>
  Object.entries(headers).find(([k]) => k.toLowerCase() === target.toLowerCase())?.[1] ?? null;

const parseUrl = (url: string): URL | null => {
  try {
    return new URL(url);
  } catch {
    return null;
  }
};

function parseRetryAfterMs(raw: string | null, nowMs: number): number | null {
  const t = raw?.trim() ?? "";

  if (t.length === 0) return null;

  const ms = /^\d+$/.test(t) ? Number(t) * 1_000 : Date.parse(t) - nowMs;

  return Number.isNaN(ms)
    ? null
    : Math.min(Math.max(0, ms), ENGINE_LIMITS.retryAfterHeaderCeilingMs);
}

const CHALLENGE_BASE_COOLDOWN_MS = 5 * 60_000;

export function findOriginRateBudget(site: SiteConfig, url: string): OriginRateBudget | undefined {
  const budgets = site.originRateBudgets;

  if (budgets === undefined || budgets.length === 0) return undefined;
  const origin = parseUrl(url)?.origin;

  if (origin === undefined) return undefined;

  return budgets.find((b) => b.origins.includes(origin));
}

export function computeDeferredCooldownMs(
  retryAfterMs: number | null,
  limits: ResolvedEngineLimits,
): number {
  return retryAfterMs === null
    ? Math.min(60_000, limits.retryAfterDeferCapMs)
    : Math.max(1_000, Math.min(retryAfterMs, limits.retryAfterDeferCapMs));
}

export function computeChallengeCooldownMs(
  retryAfterMs: number | null,
  attempt: number,
  limits: ResolvedEngineLimits,
): number {
  const exponent = Math.max(0, Math.min(6, Math.floor(attempt) - 1));
  const doubled = Math.min(CHALLENGE_BASE_COOLDOWN_MS * 2 ** exponent, limits.retryAfterDeferCapMs);

  return retryAfterMs === null
    ? doubled
    : Math.max(1_000, Math.min(Math.max(doubled, retryAfterMs), limits.retryAfterDeferCapMs));
}

export function createChunkTransportSession(
  startedAt: number,
  initialLastByLane?: Readonly<Record<string, number>> | undefined,
): ChunkTransportSession {
  return {
    cookiesByOrigin: new Map(),
    formTokensByOrigin: new Map(),
    lastByLane: new Map(Object.entries(initialLastByLane ?? {})),
    chunkStartedAt: startedAt,
    requestSeq: 0,
    lastPhotoMirrorAt: null,
    bootstrapped: false,
  };
}

function decodeHtmlAttrValue(raw: string): string {
  return raw.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/giu, (entity, key: string) => {
    const lower = key.toLowerCase();

    if (lower === "amp") return "&";

    if (lower === "lt") return "<";

    if (lower === "gt") return ">";

    if (lower === "quot") return '"';

    if (lower === "apos") return "'";

    if (lower.startsWith("#x")) {
      const cp = Number.parseInt(lower.slice(2), 16);

      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : entity;
    }

    if (lower.startsWith("#")) {
      const cp = Number.parseInt(lower.slice(1), 10);

      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : entity;
    }

    return entity;
  });
}

function extractFormInputValue(html: string, fieldName: string): string | null {
  for (const [tag] of html.matchAll(/<input\b[^>]*>/giu)) {
    let name: string | null = null;
    let value: string | null = null;

    for (const m of tag
      .slice(6)
      .matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu)) {
      const k = m[1]?.toLowerCase();
      const v = m[2] ?? m[3] ?? m[4] ?? "";

      if (k === "name") name = decodeHtmlAttrValue(v);
      else if (k === "value") value = decodeHtmlAttrValue(v);
    }

    if (name === fieldName && value !== null && value.length > 0 && value.length <= 4096) {
      return value;
    }
  }

  return null;
}

function captureFormToken(
  session: ChunkTransportSession,
  url: string,
  html: string,
  fieldName: string | undefined,
): void {
  if (fieldName === undefined || html.length === 0) return;
  const token = extractFormInputValue(html, fieldName);

  if (token === null) return;
  const origin = parseUrl(url)?.origin ?? url;
  session.formTokensByOrigin.set(origin, token);
}

function injectFormToken(body: string, fieldName: string, token: string): string {
  const params = new URLSearchParams(body);
  params.set(fieldName, token);

  return params.toString();
}

function captureCookies(
  session: ChunkTransportSession,
  url: string,
  headers: HeaderRecord,
  setCookies?: readonly string[],
) {
  const origin = parseUrl(url)?.origin ?? url;
  const list = setCookies?.length ? setCookies : splitSetCookies(getHeader(headers, "set-cookie"));

  for (const raw of list) {
    const pair = raw.split(";")[0]?.trim() ?? "";
    const eq = pair.indexOf("=");

    if (eq <= 0) continue;
    const jar = session.cookiesByOrigin.get(origin) ?? new Map<string, string>();
    jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    session.cookiesByOrigin.set(origin, jar);
  }
}

async function readBodyCapped(response: Response, finalUrl: string, req: TransportFetchRequest) {
  if (response.body === null) {
    return {
      text: "",
      rawBytes: req.binaryBody === true ? new Uint8Array(0) : undefined,
      bytes: 0,
    };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | null = null;

  const aborted = new Promise<never>((_r, reject) => {
    onAbort = () => {
      reject(new AdapterError(timeoutErr(finalUrl, `Body timed out.`)));
      void reader.cancel();
    };

    if (req.signal.aborted) onAbort();
    else req.signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    for (;;) {
      const step = await Promise.race([reader.read(), aborted]);

      if (step.done) break;
      total += step.value.byteLength;

      if (total > req.maxBodyBytes) {
        await reader.cancel();
        throw new AdapterError(
          TransportFailure.TruncatedBody({
            url: finalUrl,
            detail: `Body exceeded ${req.maxBodyBytes} B (${total} B).`,
          }),
        );
      }

      chunks.push(step.value);
    }

    const joined = Buffer.concat(chunks);

    return req.binaryBody === true
      ? { text: "", rawBytes: new Uint8Array(joined), bytes: total }
      : { text: joined.toString("utf8"), rawBytes: undefined, bytes: total };
  } finally {
    if (onAbort !== null) req.signal.removeEventListener("abort", onAbort);
  }
}

function createStreamedBodyReader(
  response: Response,
  finalUrl: string,
  req: TransportFetchRequest,
): TransportRawBodyStream {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = response.body?.getReader() ?? null;
  let consumed = false;

  const cancel = async () => {
    const active = reader;

    if (active === null) return;
    reader = null;

    try {
      await active.cancel();
    } catch {
      // Ignore cancel errors during cleanup.
    } finally {
      active.releaseLock();
    }
  };

  return {
    cancel,
    readTextChunks: async (onChunk) => {
      if (consumed) {
        throw new AdapterError(netErr(finalUrl, "Response body stream was already consumed."));
      }

      consumed = true;
      const active = reader;

      if (active === null) return 0;

      const decoder = new TextDecoder("utf-8", { fatal: true });
      let total = 0;
      let abortError: AdapterError | null = null;

      const onAbort = () => {
        abortError = new AdapterError(timeoutErr(finalUrl, `Body timed out.`));
        void active.cancel().catch(() => undefined);
      };

      if (req.signal.aborted) onAbort();
      else req.signal.addEventListener("abort", onAbort, { once: true });

      try {
        for (;;) {
          if (abortError !== null) throw abortError;
          let value: Uint8Array | null = null;

          try {
            const step = await active.read();

            if (abortError !== null) throw abortError;

            if (!step.done) {
              total += step.value.byteLength;

              if (total > req.maxBodyBytes) {
                await active.cancel();
                throw new AdapterError(
                  TransportFailure.TruncatedBody({
                    url: finalUrl,
                    detail: `Body exceeded ${req.maxBodyBytes} B (${total} B).`,
                  }),
                );
              }

              value = step.value;
            }
          } catch (cause) {
            if (cause instanceof AdapterError) throw cause;

            if (abortError !== null) throw abortError;

            if (req.signal.aborted) {
              throw new AdapterError(timeoutErr(finalUrl, `Timed out after ${req.timeoutMs} ms.`));
            }

            throw new AdapterError(
              netErr(finalUrl, cause instanceof Error ? cause.message : String(cause)),
            );
          }

          if (value === null) break;

          const piece = decoder.decode(value, { stream: true });

          if (piece.length > 0) onChunk(piece);
        }

        if (abortError !== null) throw abortError;

        let tail: string;

        try {
          tail = decoder.decode();
        } catch (cause) {
          throw new AdapterError(
            netErr(finalUrl, cause instanceof Error ? cause.message : String(cause)),
          );
        }

        if (tail.length > 0) onChunk(tail);

        return total;
      } finally {
        req.signal.removeEventListener("abort", onAbort);
        await cancel();
      }
    },
  };
}

export function createHttpTransportAdapter(
  fetchImpl: FetchLike = globalThis.fetch,
): TransportAdapter {
  return {
    kind: "http",
    name: "default-http",
    send: (req) =>
      Effect.tryPromise({
        try: async () => {
          let { url, method, body, headers } = req;
          const initialHost = parseUrl(url)?.host.toLowerCase() ?? null;
          let response: Response | null = null;

          for (let hop = 0; hop <= 5; hop += 1) {
            const init: RequestInit = { method, headers, signal: req.signal, redirect: "manual" };

            if (body !== undefined) init.body = body;
            const res = await fetchImpl(url, init);

            if (!REDIRECTS.has(res.status)) {
              response = res;
              break;
            }

            const loc = res.headers.get("location");

            if (loc === null && req.allowedStatuses?.includes(res.status) === true) {
              response = res;
              break;
            }

            if (req.followRedirects === false) {
              await res.body?.cancel().catch(() => undefined);
              const target = loc !== null ? (URL.parse(loc, url)?.href ?? loc) : url;

              throw new AdapterError(
                httpErr(
                  res.status,
                  target,
                  `Blocked HTTP ${res.status} redirect from ${url}${loc !== null ? ` to ${target}` : ""}.`,
                ),
              );
            }

            if (loc === null || hop === 5)
              throw new AdapterError(
                httpErr(res.status, loc ?? url, `Redirect error from ${url}.`),
              );

            const nextUrl = new URL(loc, url).href;

            if ((parseUrl(nextUrl)?.host.toLowerCase() ?? null) !== initialHost) {
              if (req.allowCrossHostRedirect !== true) {
                throw new AdapterError(
                  httpErr(res.status, nextUrl, `Blocked cross-host redirect to ${nextUrl}.`),
                );
              }

              headers = Object.fromEntries(
                Object.entries(headers).filter(([k]) => !SENSITIVE_HEADERS.has(k.toLowerCase())),
              );
            }

            if (res.status === 303) {
              method = "GET";
              body = undefined;
            }

            url = nextUrl;
          }

          if (response === null) throw new AdapterError(netErr(req.url, "No HTTP response."));

          const setCookies =
            "getSetCookie" in response.headers && response.headers.getSetCookie().length > 0
              ? response.headers.getSetCookie()
              : splitSetCookies(response.headers.get("set-cookie"));

          const finalUrl = response.url.length > 0 ? response.url : url;

          const headersOut = Object.fromEntries(
            [...response.headers.entries()].map(([k, v]) => [k.toLowerCase(), v]),
          );

          if (req.streamBody === true) {
            return {
              status: response.status,
              finalUrl,
              headers: headersOut,
              setCookies,
              body: "",
              bytes: 0,
              bodyStream: createStreamedBodyReader(response, finalUrl, req),
            };
          }

          const read = await readBodyCapped(response, finalUrl, req);

          return {
            status: response.status,
            finalUrl,
            headers: headersOut,
            setCookies,
            body: read.text,
            rawBytes: read.rawBytes,
            bytes: read.bytes,
          };
        },
        catch: (cause) =>
          cause instanceof AdapterError
            ? cause.failure
            : req.signal.aborted
              ? timeoutErr(req.url, `Timed out after ${req.timeoutMs} ms.`)
              : netErr(req.url, cause instanceof Error ? cause.message : String(cause)),
      }),
  };
}

function classifyResponse(
  raw: TransportRawResponse,
  page: PageRequest,
  site: SiteConfig,
  requestUrl: string,
  limits: ResolvedEngineLimits,
  nowMs: number,
): TransportFailure | null {
  const url = raw.finalUrl;

  if (raw.truncated === true || raw.bytes > limits.maxBodyBytes) {
    return TransportFailure.TruncatedBody({
      url,
      detail: `Response (${raw.bytes} B) > ${limits.maxBodyBytes} B.`,
    });
  }

  if (raw.status === 429) {
    const isChallenge =
      getHeader(raw.headers, "x-vercel-mitigated")?.trim().toLowerCase() === "challenge";

    return TransportFailure.RateLimited({
      url,
      retryAfterMs: parseRetryAfterMs(getHeader(raw.headers, "retry-after"), nowMs),
      challenge: isChallenge ? true : undefined,
      detail: isChallenge ? `HTTP 429 security challenge for ${url}.` : `HTTP 429 for ${url}.`,
      httpStatus: 429,
    });
  }

  if (
    site.challengePolicy === "defer" &&
    raw.status === 403 &&
    getHeader(raw.headers, "cf-mitigated")?.trim().toLowerCase() === "challenge"
  ) {
    return TransportFailure.Challenge({
      url,
      retryAfterMs: parseRetryAfterMs(getHeader(raw.headers, "retry-after"), nowMs),
      detail: `HTTP 403 (Cloudflare challenge) for ${url}.`,
    });
  }

  if (
    (raw.status < 200 || raw.status >= 300 || raw.status === 206) &&
    page.allowedStatuses?.includes(raw.status) !== true
  ) {
    return httpErr(raw.status, url, `HTTP ${raw.status} for ${url}.`);
  }

  if (
    raw.status >= 200 &&
    raw.status < 300 &&
    getHeader(raw.headers, "content-range") !== null &&
    page.allowedStatuses?.includes(raw.status) !== true
  ) {
    return httpErr(raw.status, url, `Partial Content-Range response for ${url}.`);
  }

  const reqUrl = parseUrl(requestUrl)?.href ?? requestUrl;
  const finalUrl = parseUrl(url)?.href ?? url;

  if (page.followRedirects === false && finalUrl !== reqUrl) {
    return httpErr(raw.status, url, `Unexpected redirect ${reqUrl} -> ${finalUrl}.`);
  }

  const reqHost = parseUrl(requestUrl)?.host.toLowerCase() ?? null;
  const finalHost = parseUrl(url)?.host.toLowerCase() ?? null;

  if (
    reqHost !== null &&
    finalHost !== null &&
    reqHost !== finalHost &&
    page.allowCrossHostRedirect !== true
  ) {
    return httpErr(raw.status, url, `Cross-host redirect ${reqHost} -> ${finalHost}.`);
  }

  if (raw.status < 200 || raw.status >= 300) return null;

  const ct = getHeader(raw.headers, "content-type")?.trim() ?? "";

  if (ct.length === 0) return null;

  const media = (ct.split(";")[0] ?? "").trim().toLowerCase();

  const okMime =
    media === page.expectedMime ||
    (page.expectedMime === "image/*" && media.startsWith("image/")) ||
    (page.expectedMime === "application/xml" && media === "text/xml") ||
    page.allowedContentTypes?.some((a) => media === a.trim().toLowerCase()) === true;

  return okMime ? null : httpErr(raw.status, url, `Expected ${page.expectedMime}, got ${ct}.`);
}

interface ExecutePageParams {
  readonly site: SiteConfig;
  readonly page: PageRequest;
  readonly limits: ResolvedEngineLimits;
  readonly transports: TransportRegistry;
  readonly session: ChunkTransportSession;
  readonly now: () => number;
  readonly sleep: (ms: number) => Effect.Effect<void>;
  readonly bypassCache?: boolean | undefined;
  readonly attemptOffset?: number | undefined;
  readonly originRequestTimes?: Record<string, number[]> | undefined;
}

/** Origin errors that usually clear on the next request, including Cloudflare's 52x. */
const RETRYABLE_HTTP_STATUSES = new Set([500, 502, 503, 504, 520, 521, 522, 523, 524]);

type BodyConsumeError<TReadError> =
  | { readonly kind: "transport"; readonly failure: TransportFailure }
  | { readonly kind: "read"; readonly error: TReadError };

function executePageLoop<TOut, TReadError>(
  params: ExecutePageParams,
  onBody: (body: PageBody) => Effect.Effect<TOut, BodyConsumeError<TReadError>>,
): Effect.Effect<TOut, TransportFailure | TReadError> {
  return Effect.gen(function* () {
    const { site, page, limits, transports, session, now, sleep } = params;
    const adapter = transports.adapters.get(site.transport);

    if (adapter === undefined)
      return yield* Effect.fail(netErr(page.url, `No adapter for "${site.transport}".`));

    const rem = () => limits.chunkWorkBudgetMs - (now() - session.chunkStartedAt);

    const wallExceeded = (url: string, detail: string) =>
      TransportFailure.ChunkWallBudgetExceeded({ url, detail });

    const sendBudgeted = (
      req: Omit<TransportFetchRequest, "timeoutMs" | "maxBodyBytes" | "signal"> & {
        readonly timeoutMs?: number | undefined;
      },
    ) =>
      Effect.gen(function* () {
        if (rem() < MIN_CHUNK_REQUEST_BUDGET_MS)
          return yield* Effect.fail(wallExceeded(req.url, "Chunk wall budget exceeded."));

        const lane =
          (site.sharedOriginGroup?.trim().length ?? 0) > 0
            ? `shared:${site.sharedOriginGroup?.trim()}`
            : `origin:${parseUrl(req.url)?.origin ?? site.baseUrl}`;

        const endToStart = site.pacing === "end-to-start";
        const last = limits.spacingMs > 0 ? session.lastByLane.get(lane) : undefined;

        if (endToStart) {
          if (last !== undefined) {
            const elapsed = now() - last;

            if (elapsed < limits.spacingMs) {
              const waitMs = elapsed < 0 ? limits.spacingMs : limits.spacingMs - elapsed;

              if (rem() - waitMs < MIN_CHUNK_REQUEST_BUDGET_MS)
                return yield* Effect.fail(
                  wallExceeded(req.url, "Chunk wall budget exceeded during pacing."),
                );

              yield* sleep(waitMs);
            }
          }
        } else {
          if (last !== undefined && now() - last < limits.spacingMs)
            yield* sleep(limits.spacingMs - (now() - last));

          session.lastByLane.set(lane, now());
        }

        const remainingMs = rem();

        if (remainingMs < MIN_CHUNK_REQUEST_BUDGET_MS)
          return yield* Effect.fail(wallExceeded(req.url, "Chunk wall budget exceeded."));

        const budget = findOriginRateBudget(site, req.url);

        if (budget !== undefined && params.originRequestTimes !== undefined) {
          const currentNow = now();

          const pruned = (params.originRequestTimes[budget.key] ?? []).filter(
            (t) => currentNow < t + budget.windowMs,
          );

          if (pruned.length >= budget.maxRequests) {
            params.originRequestTimes[budget.key] = pruned;
            const oldest = pruned[0] ?? currentNow;
            const waitMs = Math.max(1_000, oldest + budget.windowMs - currentNow);

            return yield* Effect.fail(
              TransportFailure.RateLimited({
                url: req.url,
                retryAfterMs: waitMs,
                detail: `Origin "${budget.key}" rolling budget (${budget.maxRequests}/${budget.windowMs}ms) reached.`,
              }),
            );
          }

          pruned.push(currentNow);
          params.originRequestTimes[budget.key] = pruned;
        }

        const effectiveTimeoutMs = Math.min(
          req.timeoutMs ?? limits.requestTimeoutMs,
          limits.requestTimeoutMs,
        );

        const budgetCapped = remainingMs < effectiveTimeoutMs;
        const timeoutMs = Math.min(effectiveTimeoutMs, remainingMs);
        const controller = new AbortController();
        const handle = setTimeout(() => controller.abort(), timeoutMs);
        let keepTimerForStream = false;

        const res = yield* adapter
          .send({
            ...req,
            timeoutMs,
            maxBodyBytes: limits.maxBodyBytes,
            signal: controller.signal,
          })
          .pipe(
            Effect.timeoutOption(timeoutMs),
            Effect.tap((opt) =>
              Effect.sync(() => {
                if (Option.isSome(opt) && opt.value.bodyStream !== undefined) {
                  keepTimerForStream = true;
                }
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                if (!keepTimerForStream) {
                  clearTimeout(handle);

                  if (endToStart) session.lastByLane.set(lane, now());
                }
              }),
            ),
            Effect.mapError((f) =>
              TransportFailure.$is("Timeout")(f) && (budgetCapped || rem() <= 0)
                ? wallExceeded(req.url, "Chunk wall budget exceeded.")
                : f,
            ),
          );

        if (Option.isNone(res)) {
          return yield* Effect.fail(
            budgetCapped || rem() <= 0
              ? wallExceeded(req.url, "Chunk wall budget exceeded.")
              : timeoutErr(req.url, `Exceeded ${timeoutMs} ms deadline.`),
          );
        }

        const rawValue = res.value;

        if (rawValue.bodyStream === undefined) return rawValue;

        const innerStream = rawValue.bodyStream;
        let streamCleaned = false;

        if (endToStart) session.lastByLane.set(lane, now());

        const finishTimer = () => {
          if (streamCleaned) return;
          streamCleaned = true;
          clearTimeout(handle);

          if (endToStart) session.lastByLane.set(lane, now());
        };

        const wrappedStream: TransportRawBodyStream = {
          cancel: async () => {
            finishTimer();
            await innerStream.cancel();
          },
          readTextChunks: async (onChunk) => {
            try {
              return await innerStream.readTextChunks(onChunk);
            } catch (cause) {
              if (cause instanceof AdapterError) {
                const mapped =
                  TransportFailure.$is("Timeout")(cause.failure) && (budgetCapped || rem() <= 0)
                    ? wallExceeded(req.url, "Chunk wall budget exceeded.")
                    : cause.failure;

                throw new StreamTransportFailure(mapped);
              }

              throw cause;
            } finally {
              finishTimer();
            }
          },
        };

        return { ...rawValue, bodyStream: wrappedStream };
      });

    const boot = site.sessionBootstrap;
    const tokenField = boot?.formTokenField;
    const pageOrigin = parseUrl(page.url)?.origin ?? page.url;

    const isTokenPost =
      tokenField !== undefined &&
      (page.method ?? "GET") === "POST" &&
      page.contentType === "application/x-www-form-urlencoded";

    const bootstrapStatusFailure = (bootRaw: TransportRawResponse): TransportFailure =>
      bootRaw.status === 429
        ? TransportFailure.RateLimited({
            url: bootRaw.finalUrl,
            retryAfterMs: parseRetryAfterMs(getHeader(bootRaw.headers, "retry-after"), now()),
            detail: `Bootstrap HTTP 429 for ${bootRaw.finalUrl}.`,
          })
        : httpErr(bootRaw.status, bootRaw.finalUrl, `Bootstrap HTTP ${bootRaw.status}.`);

    if (boot !== undefined && tokenField === undefined && !session.bootstrapped) {
      const bootRaw = yield* sendBudgeted({
        url: boot.url,
        method: "GET",
        headers: { "user-agent": resolveUserAgent(site), accept: "text/html,*/*;q=0.8" },
      });

      captureCookies(session, bootRaw.finalUrl, bootRaw.headers, bootRaw.setCookies);

      if (!boot.acceptStatuses.includes(bootRaw.status)) {
        return yield* Effect.fail(bootstrapStatusFailure(bootRaw));
      }

      session.bootstrapped = true;
    }

    if (boot !== undefined && isTokenPost && !session.formTokensByOrigin.has(pageOrigin)) {
      const bootRaw = yield* sendBudgeted({
        url: boot.url,
        method: "GET",
        headers: { "user-agent": resolveUserAgent(site), accept: "text/html" },
      });

      captureCookies(session, bootRaw.finalUrl, bootRaw.headers, bootRaw.setCookies);

      if (!boot.acceptStatuses.includes(bootRaw.status)) {
        return yield* Effect.fail(bootstrapStatusFailure(bootRaw));
      }

      captureFormToken(session, bootRaw.finalUrl, bootRaw.body, tokenField);

      if (!session.formTokensByOrigin.has(pageOrigin)) {
        return yield* Effect.fail(
          httpErr(
            bootRaw.status,
            bootRaw.finalUrl,
            `Bootstrap response missing form token "${tokenField}".`,
          ),
        );
      }
    }

    let attempt = 0;
    const isPhotoHeadCheck = page.method === "HEAD" && page.expectedMime === "image/*";
    const pageBudget = findOriginRateBudget(site, page.url);

    const retryOrFail = (f: TransportFailure) =>
      Effect.gen(function* () {
        const backoff = limits.retryBaseBackoffMs * 2 ** attempt;

        const isRetryableHttp =
          TransportFailure.$is("HttpError")(f) &&
          (RETRYABLE_HTTP_STATUSES.has(f.status) ||
            page.retryableStatuses?.includes(f.status) === true);

        const delay =
          attempt >= limits.maxRetries
            ? null
            : TransportFailure.$is("Timeout")(f) ||
                TransportFailure.$is("NetworkError")(f) ||
                isRetryableHttp
              ? backoff
              : !isPhotoHeadCheck &&
                  pageBudget === undefined &&
                  TransportFailure.$is("RateLimited")(f) &&
                  f.challenge !== true &&
                  (f.retryAfterMs ?? backoff) <= limits.retryAfterInPlaceCapMs
                ? (f.retryAfterMs ?? backoff)
                : null;

        if (delay === null) return yield* Effect.fail(f);

        if (delay >= rem()) {
          return yield* Effect.fail(
            TransportFailure.$is("RateLimited")(f)
              ? f
              : wallExceeded(page.url, "Wall budget exceeded during retry."),
          );
        }

        yield* sleep(delay);
        attempt += 1;
      });

    for (;;) {
      const hdrs = new Map<string, string>([
        ["user-agent", resolveUserAgent(site, page)],
        ["accept", ACCEPT_BY_MIME[page.expectedMime]],
      ]);

      if (page.contentType !== undefined) hdrs.set("content-type", page.contentType);

      for (const [k, v] of Object.entries(page.extraHeaders ?? {})) {
        const lower = k.toLowerCase();

        if (lower !== "user-agent") hdrs.set(lower, v);
      }

      const jar = session.cookiesByOrigin.get(parseUrl(page.url)?.origin ?? page.url);

      if (jar && jar.size > 0) {
        const merged = new Map<string, string>();
        const existingCookie = hdrs.get("cookie");

        if (existingCookie !== undefined) {
          for (const pair of existingCookie.split(";")) {
            const trimmed = pair.trim();
            const eq = trimmed.indexOf("=");

            if (eq > 0) merged.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
          }
        }

        for (const [ck, cv] of jar.entries()) {
          if (!merged.has(ck)) merged.set(ck, cv);
        }

        hdrs.set("cookie", [...merged.entries()].map(([k, v]) => `${k}=${v}`).join("; "));
      }

      if (params.bypassCache === true) {
        hdrs.set("cache-control", "no-cache");
        hdrs.set("pragma", "no-cache");
      }

      const liveToken = isTokenPost ? session.formTokensByOrigin.get(pageOrigin) : undefined;

      const wireBody =
        liveToken !== undefined && tokenField !== undefined && page.body !== undefined
          ? injectFormToken(page.body, tokenField, liveToken)
          : page.body;

      const attemptUrl = (() => {
        const pageUrl =
          page.cacheBustParam !== undefined
            ? withFreshCacheBust(page.url, page.cacheBustParam)
            : page.url;

        if (site.cacheBustQueryParam === undefined || parseUrl(pageUrl) === null) return pageUrl;

        session.requestSeq += 1;
        const token = `${now()}-${params.attemptOffset ?? 0}-${session.requestSeq}`;
        const sep = pageUrl.includes("?") ? "&" : "?";

        return `${pageUrl}${sep}${encodeURIComponent(site.cacheBustQueryParam)}=${encodeURIComponent(token)}`;
      })();

      const sentCookieNames: string[] = [];
      const cookieHeader = hdrs.get("cookie");

      if (cookieHeader !== undefined) {
        const seenCookieNames = new Set<string>();

        for (const pair of cookieHeader.split(";")) {
          const trimmed = pair.trim();
          const eq = trimmed.indexOf("=");

          if (eq > 0) {
            const name = trimmed.slice(0, eq).trim();

            if (name.length > 0 && !seenCookieNames.has(name)) {
              seenCookieNames.add(name);
              sentCookieNames.push(name);
            }
          }
        }
      }

      const res = yield* Effect.result(
        sendBudgeted({
          url: attemptUrl,
          method: page.method ?? "GET",
          headers: Object.fromEntries(hdrs),
          body: wireBody,
          timeoutMs: page.timeoutMs,
          followRedirects: page.followRedirects,
          allowCrossHostRedirect: page.allowCrossHostRedirect,
          allowedStatuses: page.allowedStatuses,
          streamBody: page.streamBody,
          binaryBody: page.expectedMime === "application/pdf",
        }),
      );

      if (Result.isFailure(res)) {
        yield* retryOrFail(res.failure);
        continue;
      }

      const raw = res.success;
      const rawStream = raw.bodyStream;
      captureCookies(session, raw.finalUrl, raw.headers, raw.setCookies);
      const failure = classifyResponse(raw, page, site, attemptUrl, limits, now());

      if (failure !== null) {
        if (isTokenPost && (raw.status === 400 || raw.status === 403)) {
          session.formTokensByOrigin.delete(pageOrigin);
        }

        if (rawStream !== undefined) {
          yield* Effect.promise(() => rawStream.cancel());
        }

        yield* retryOrFail(failure);
        continue;
      }

      if (tokenField !== undefined && raw.status >= 200 && raw.status < 300) {
        captureFormToken(session, raw.finalUrl, raw.body, tokenField);
      }

      const rawCf = getHeader(raw.headers, "cf-cache-status")?.trim() ?? "";
      const rawAge = getHeader(raw.headers, "age")?.trim() ?? "";
      const rawProxyCache = getHeader(raw.headers, "x-proxy-cache")?.trim() ?? "";
      const rawXCache = getHeader(raw.headers, "x-cache")?.trim() ?? "";
      const proxyCacheUpper = rawProxyCache.toUpperCase();

      if (
        site.rejectCachedProxyResponse === true &&
        proxyCacheUpper.length > 0 &&
        proxyCacheUpper !== "MISS" &&
        proxyCacheUpper !== "BYPASS" &&
        attempt < limits.maxRetries
      ) {
        if (rawStream !== undefined) {
          yield* Effect.promise(() => rawStream.cancel());
        }

        const backoff = limits.retryBaseBackoffMs * 2 ** attempt;

        if (backoff >= rem()) {
          return yield* Effect.fail(
            wallExceeded(attemptUrl, "Wall budget exceeded during proxy-cache retry."),
          );
        }

        yield* sleep(backoff);
        attempt += 1;
        continue;
      }

      let streamedBytes = 0;

      const stream =
        rawStream === undefined
          ? undefined
          : {
              forEachTextChunk: async (onChunk: (chunk: string) => void) => {
                streamedBytes = await rawStream.readTextChunks(onChunk);

                return streamedBytes;
              },
              bytesRead: () => streamedBytes,
              cancel: () => rawStream.cancel(),
            };

      const pageBody: PageBody = {
        finalUrl: raw.finalUrl,
        status: raw.status,
        fetchedAt: now(),
        cache: {
          cfCacheStatus: rawCf.length > 0 ? rawCf : null,
          ageSeconds:
            /^\d+$/.test(rawAge) && Number.isSafeInteger(Number(rawAge)) ? Number(rawAge) : null,
          proxyCacheStatus: rawProxyCache.length > 0 ? rawProxyCache : null,
          xCache: rawXCache.length > 0 ? rawXCache : null,
        },
        contentType: getHeader(raw.headers, "content-type"),
        bytes: raw.bytes,
        body: raw.body,
        rawBytes: raw.rawBytes,
        stream,
        sentCookieNames,
      };

      const consumed = yield* Effect.result(onBody(pageBody));

      if (Result.isFailure(consumed)) {
        if (consumed.failure.kind === "transport") {
          yield* retryOrFail(consumed.failure.failure);
          continue;
        }

        return yield* Effect.fail(consumed.failure.error);
      }

      return consumed.success;
    }
  });
}

export const EngineTransport = {
  executePage(params: ExecutePageParams): Effect.Effect<PageBody, TransportFailure> {
    return executePageLoop<PageBody, never>(params, (body) => Effect.succeed(body));
  },

  executePageWithRead<TResult, TReadError>(
    params: ExecutePageParams & {
      readonly read: (body: PageBody) => Promise<TResult>;
      readonly mapReadError: (cause: unknown) => TReadError;
    },
  ): Effect.Effect<
    { readonly body: PageBody; readonly result: TResult },
    TransportFailure | TReadError
  > {
    return executePageLoop(params, (pageBody) => {
      const stream = pageBody.stream;

      return Effect.tryPromise({
        try: () => params.read(pageBody),
        catch: (cause): BodyConsumeError<TReadError> =>
          cause instanceof StreamTransportFailure
            ? { kind: "transport", failure: cause.failure }
            : { kind: "read", error: params.mapReadError(cause) },
      }).pipe(
        Effect.ensuring(stream !== undefined ? Effect.promise(() => stream.cancel()) : Effect.void),
        Effect.map((result) => ({
          body:
            stream !== undefined && stream.bytesRead() > pageBody.bytes
              ? { ...pageBody, bytes: stream.bytesRead() }
              : pageBody,
          result,
        })),
      );
    });
  },
} as const;
