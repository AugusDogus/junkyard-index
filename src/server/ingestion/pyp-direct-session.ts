import { isUtf8 } from "node:buffer";
import { execFile, type ExecFileException } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Sentry from "@sentry/nextjs";
import { Effect, Either, Scope } from "effect";
import { API_ENDPOINTS } from "~/lib/constants";
import { crawlTraffic, type CrawlTraffic } from "./crawl-traffic";
import { PypSessionError } from "./errors";
import {
  decodePypLocations,
  parsePypInventoryPageHtml,
  type PypInventoryPage,
  type PypLocation,
} from "./pyp-api";
import {
  observingPypCalls,
  observingPassivePypCalls,
  recordPypCall,
  type PypCurlCall,
} from "./pyp-field-step";
import { recordPypNativeResponse } from "./pyp-native-observer";
import { recordCapturedPage } from "./page-recorder";

export type PypPageFetchResult =
  | { readonly kind: "page"; readonly page: PypInventoryPage }
  | {
      readonly kind: "not_found";
      readonly storeCode: string;
      readonly pageNumber: number;
    };

export interface PypSession {
  readonly locations: readonly PypLocation[];
  fetchInventoryPage(
    storeCode: string,
    pageNumber: number,
  ): Effect.Effect<PypPageFetchResult, PypSessionError>;
  fetchInventoryPages?(
    storeCode: string,
    pageNumbers: readonly number[],
  ): Effect.Effect<
    readonly Either.Either<PypPageFetchResult, PypSessionError>[]
  >;
}

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const STATUS_MARKER = "\n__PYP_HTTP_STATUS__";
const BATCH_MARKER = "__PYP_BATCH_STATUS__\t";
const RETRYABLE_CURL_CODES = new Set([6, 7, 18, 28, 35, 52, 55, 56, 92]);
const RETRY_DELAYS_MS = [1_000, 2_000] as const;

export class PypHttpStatusError extends Error {
  readonly status: number;
  readonly challenge: boolean;
  readonly retryAfterMs: number | null;

  constructor(
    status: number,
    options: {
      readonly challenge?: boolean;
      readonly retryAfterMs?: number | null;
    } = {},
  ) {
    super(
      `PYP direct HTTP request returned status ${status}${options.challenge ? " (Cloudflare challenge)" : ""}`,
    );
    this.name = "PypHttpStatusError";
    this.status = status;
    this.challenge = options.challenge === true;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

class RetryablePypRequestError extends Error {
  readonly httpError: PypHttpStatusError | null;

  constructor(message: string, httpError: PypHttpStatusError | null = null) {
    super(message);
    this.name = "RetryablePypRequestError";
    this.httpError = httpError;
  }
}

interface CurlContext {
  readonly baseUrl: string;
  readonly cookieFile: string;
}

type CurlResponse =
  | {
      readonly kind: "ok";
      readonly attemptId: string;
      readonly receivedAt: number;
      readonly body: Buffer;
    }
  | {
      readonly kind: "not_found";
      readonly attemptId: string;
      readonly receivedAt: number;
    };

interface DirectState extends CurlContext {
  readonly directory: string;
  readonly locations: readonly PypLocation[];
  readonly locationByCode: ReadonlyMap<string, PypLocation>;
}

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function parseRetryAfterHeader(raw: string | undefined): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : null;
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return null;
  const delta = timestamp - Date.now();
  return delta > 0 ? delta : null;
}

function curlFailure({ code }: ExecFileException, stderr: string): Error {
  const detail = stderr.trim().split("\n").at(-1)?.slice(0, 200);
  const message = `PYP direct HTTP request failed (curl exit ${String(code ?? "unknown")})${detail ? `: ${detail}` : ""}. Check PYP access from this runtime.`;
  return typeof code === "number" && RETRYABLE_CURL_CODES.has(code)
    ? new RetryablePypRequestError(message)
    : new Error(message);
}

function recordCurlAttempt(
  traffic: CrawlTraffic | undefined,
  call: Pick<PypCurlCall, "attemptId" | "startedAt" | "finishedAt">,
  url: string,
  yard: string | undefined,
  metadata: string,
  receivedBody: boolean,
  error: { readonly code?: number | string | null } | null,
  passive: boolean,
) {
  const target = new URL(url);
  const [code, size, mitigation, retryAfter] = metadata.split("\t");
  const requestBytes = size && /^\d+$/.test(size) ? Number(size) : null;
  const status = code && /^[2-5]\d\d$/.test(code) ? Number(code) : null;
  const challenge = mitigation?.trim().toLowerCase() === "challenge";
  const sent = status !== null || (requestBytes ?? 0) > 0 || receivedBody;
  const settledBeforeSend =
    requestBytes === 0 && (error?.code === 6 || error?.code === 7);
  recordPypCall({
    ...call,
    host: target.hostname,
    yard: yard ?? null,
    page: target.searchParams.has("page")
      ? Number(target.searchParams.get("page"))
      : null,
    requestBytes,
    status,
    challenge,
    ...(!passive || retryAfter === undefined
      ? {}
      : {
          retryAfter: /^[\x20-\x7e]{1,96}$/.test(retryAfter)
            ? retryAfter
            : null,
        }),
    physical: sent ? "sent" : settledBeforeSend ? "unsent" : "unknown",
    failed: error !== null,
  });
  if (!traffic || !sent) return;
  const settle = traffic.dispatch(
    target.hostname,
    "http",
    call.startedAt,
    yard,
  );
  if (status !== null) settle({ kind: "response", status, challenge });
}

interface RequestOptions {
  readonly headers: readonly string[];
  readonly yard?: string;
  readonly writeCookies?: boolean;
  readonly allowNotFound?: boolean;
}

async function requestOnce(
  context: CurlContext,
  path: string,
  options: RequestOptions,
): Promise<CurlResponse> {
  const url = `${context.baseUrl}${path}`;
  const traffic = crawlTraffic.getStore();
  const observe = traffic !== undefined || observingPypCalls();
  const passive = observingPassivePypCalls();
  const attemptId = randomUUID();
  const startedAt = Date.now();
  const args = [
    "--disable", // Ignore curlrc so the fixed-origin request cannot gain redirects.
    // Passive census evidence accounts for exactly one curl transfer per attempt.
    ...(passive ? ["--http1.1"] : []),
    "--max-time",
    "45",
    "--silent",
    "--show-error",
    "--cookie",
    context.cookieFile,
    ...(options.writeCookies ? ["--cookie-jar", context.cookieFile] : []),
    "--user-agent",
    USER_AGENT,
    ...options.headers.flatMap((header) => ["--header", header]),
    "--write-out",
    `%{stderr}${STATUS_MARKER}%{http_code}\t%{size_request}\t%header{cf-mitigated}\t%header{retry-after}\t%{url_effective}\t%header{content-type}\t%header{cf-cache-status}\t%header{age}`,
    url,
  ];
  const { error, body, stderr } = await new Promise<{
    error: ExecFileException | null;
    body: Buffer;
    stderr: Buffer;
  }>((resolve) => {
    execFile(
      "curl",
      args,
      { timeout: 50_000, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" },
      (error, body, stderr) => resolve({ error, body, stderr }),
    );
  });
  // curl writes metadata even on transfer errors. Keep it off the body channel
  // and out of retry diagnostics, which can reach logs.
  const receivedAt = Date.now();
  const [diagnostic = "", metadata = ""] = stderr
    .toString("utf8")
    .split(STATUS_MARKER, 2);
  if (observe)
    recordCurlAttempt(
      traffic,
      { attemptId, startedAt, finishedAt: receivedAt },
      url,
      options.yard,
      metadata,
      body.length > 0,
      error,
      passive,
    );
  if (error) throw curlFailure(error, diagnostic);
  const [statusRaw, , mitigation, retryAfterRaw, effectiveUrlRaw, contentTypeRaw, cfCacheStatusRaw, ageRaw] = metadata.split("\t");
  if (!statusRaw || !/^\d{3}$/.test(statusRaw))
    throw new Error("PYP curl response omitted HTTP status");
  const status = Number(statusRaw);
  recordCapturedPage({ transport: "curl", url, finalUrl: effectiveUrlRaw?.trim() || url, status, fetchedAt: receivedAt, headers: ([["content-type", contentTypeRaw], ["cf-cache-status", cfCacheStatusRaw], ["age", ageRaw], ["retry-after", retryAfterRaw]] as const).flatMap(([k, v]) => (v?.trim() ? [[k, v.trim()] as const] : [])), body: body.length > 0 ? body : null });
  const challenge = mitigation?.trim().toLowerCase() === "challenge";
  const retryAfterMs = parseRetryAfterHeader(retryAfterRaw);
  if (status === 404 && options.allowNotFound) {
    return { kind: "not_found", attemptId, receivedAt };
  }
  if (status !== 200) {
    const httpError = new PypHttpStatusError(status, {
      challenge,
      retryAfterMs,
    });
    if (status === 429 || (status >= 500 && status <= 599)) {
      throw new RetryablePypRequestError(httpError.message, httpError);
    }
    throw httpError;
  }
  return { kind: "ok", attemptId, receivedAt, body };
}

async function request(
  context: CurlContext,
  path: string,
  options: RequestOptions,
): Promise<CurlResponse> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestOnce(context, path, options);
    } catch (cause) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (!(cause instanceof RetryablePypRequestError) || delay === undefined) {
        if (cause instanceof RetryablePypRequestError && cause.httpError) {
          throw cause.httpError;
        }
        throw cause;
      }
      try {
        Sentry.logger.warn("PYP direct HTTP request retry", {
          source: "pyp",
          path,
          attempt: attempt + 1,
          delayMs: delay,
          error: cause.message.slice(0, 500),
        });
      } catch (reportError) {
        console.error("Failed to report PYP HTTP retry", reportError);
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export function parsePypLocationsJson(jsonText: string): PypLocation[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (cause) {
    throw new Error(
      `PYP locations API returned invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  const locations = decodePypLocations(parsed);
  if (locations.length < 20) {
    throw new Error(
      `PYP locations API returned ${locations.length} valid locations; expected at least 20`,
    );
  }
  return locations;
}

async function loadDirectory(
  context: CurlContext,
): Promise<readonly PypLocation[]> {
  await rm(context.cookieFile, { force: true });
  const response = await request(context, API_ENDPOINTS.PYP_LOCATIONS_API, {
    headers: [
      "Accept: application/json",
      "Accept-Language: en-US,en;q=0.9",
      `Referer: ${context.baseUrl}/locations`,
    ],
    writeCookies: true,
  });
  if (response.kind !== "ok") {
    throw new Error("PYP locations API returned HTTP 404");
  }
  const jsonText = response.body.toString("utf8");
  const locations = parsePypLocationsJson(jsonText);
  await recordPypNativeResponse(() => {
    if (!isUtf8(response.body)) throw new Error("PYP directory is not UTF-8");
    return {
      kind: "directory",
      attemptId: response.attemptId,
      receivedAt: response.receivedAt,
      body: new Uint8Array(response.body),
    };
  });
  return locations;
}

async function openDirectState(options: {
  baseUrl: string;
  temporaryRoot: string;
}): Promise<DirectState> {
  const directory = await mkdtemp(join(options.temporaryRoot, "pyp-direct-"));
  const context: CurlContext = {
    baseUrl: options.baseUrl,
    cookieFile: join(directory, "cookies.txt"),
  };
  try {
    const locations = await loadDirectory(context);
    const locationByCode = new Map(
      locations.map((location) => [location.locationCode, location] as const),
    );
    return { directory, ...context, locations, locationByCode };
  } catch (cause) {
    await rm(directory, { recursive: true, force: true });
    throw cause;
  }
}

interface BatchRequestItem {
  readonly pageNumber: number;
  readonly path: string;
  readonly allowNotFound: boolean;
}

type BatchItemResponse =
  | CurlResponse
  | { readonly kind: "retry_single" }
  | { readonly kind: "error"; readonly error: Error };

async function requestBatchOnce(
  state: DirectState,
  items: readonly BatchRequestItem[],
  options: { readonly headers: readonly string[]; readonly yard?: string },
): Promise<readonly BatchItemResponse[]> {
  if (items.length === 0) return [];
  const traffic = crawlTraffic.getStore();
  const observe = traffic !== undefined || observingPypCalls();
  const batchId = randomUUID();
  const startedAt = Date.now();
  const prepared = items.map((item, index) => ({
    ...item,
    index,
    attemptId: randomUUID(),
    url: `${state.baseUrl}${item.path}`,
    outputPath: join(state.directory, `batch-${batchId}-${index}.body`),
  }));

  const args: string[] = [
    "--disable",
    "--silent",
    "--show-error",
    "--parallel",
    "--parallel-max",
    String(prepared.length),
    "--parallel-immediate",
  ];
  for (const item of prepared) {
    if (item.index > 0) args.push("--next");
    args.push(
      "--max-time",
      "45",
      "--cookie",
      state.cookieFile,
      "--user-agent",
      USER_AGENT,
      ...options.headers.flatMap((header) => ["--header", header]),
      "--output",
      item.outputPath,
      "--write-out",
      `${BATCH_MARKER}${item.index}\t%{http_code}\t%{size_request}\t%header{cf-mitigated}\t%header{retry-after}\t%{exitcode}\t%{url_effective}\t%header{content-type}\t%header{cf-cache-status}\t%header{age}\n`,
      item.url,
    );
  }

  try {
    const { stdout } = await new Promise<{
      error: ExecFileException | null;
      stdout: string;
      stderr: string;
    }>((resolve) => {
      execFile(
        "curl",
        args,
        { timeout: 60_000, maxBuffer: 1024 * 1024, encoding: "utf8" },
        (error, stdout, stderr) => resolve({ error, stdout, stderr }),
      );
    });
    const receivedAt = Date.now();
    const metaByIndex = new Map<
      number,
      {
        readonly statusRaw: string;
        readonly sizeRaw: string;
        readonly mitigation: string;
        readonly retryAfterRaw: string;
        readonly exitCode: number | null;
        readonly extra: readonly string[];
      }
    >();
    for (const line of stdout.split("\n")) {
      if (!line.startsWith(BATCH_MARKER)) continue;
      const [
        ,
        indexRaw = "",
        statusRaw = "",
        sizeRaw = "",
        mitigation = "",
        retryAfterRaw = "",
        exitCodeRaw = "",
        ...extra
      ] = line.split("\t");
      const parsedIndex = Number(indexRaw);
      if (!Number.isSafeInteger(parsedIndex)) continue;
      const parsedExit = /^\d+$/.test(exitCodeRaw.trim())
        ? Number(exitCodeRaw.trim())
        : null;
      metaByIndex.set(parsedIndex, {
        statusRaw: statusRaw.trim(),
        sizeRaw: sizeRaw.trim(),
        mitigation: mitigation.trim(),
        retryAfterRaw: retryAfterRaw.trim(),
        exitCode: parsedExit,
        extra: extra.map((s) => s.trim()),
      });
    }

    const responses: BatchItemResponse[] = [];
    for (const item of prepared) {
      const meta = metaByIndex.get(item.index);
      if (!meta) {
        responses.push({ kind: "retry_single" });
        continue;
      }
      const status = /^\d{3}$/.test(meta.statusRaw)
        ? Number(meta.statusRaw)
        : null;
      const exitOk = meta.exitCode === 0;
      let body: Buffer | null = null;
      if (exitOk && status === 200) {
        try {
          body = await readFile(item.outputPath);
        } catch {
          body = null;
        }
      }
      if (observe) {
        recordCurlAttempt(
          traffic,
          { attemptId: item.attemptId, startedAt, finishedAt: receivedAt },
          item.url,
          options.yard,
          `${meta.statusRaw}\t${meta.sizeRaw}\t${meta.mitigation}\t${meta.retryAfterRaw}`,
          body !== null && body.length > 0,
          exitOk ? null : { code: meta.exitCode ?? undefined },
          false,
        );
      }
      if (!exitOk || status === null) {
        responses.push({ kind: "retry_single" });
        continue;
      }
      recordCapturedPage({ transport: "curl", url: item.url, finalUrl: meta.extra[0] || item.url, status, fetchedAt: receivedAt, headers: ([["content-type", meta.extra[1]], ["cf-cache-status", meta.extra[2]], ["age", meta.extra[3]], ["retry-after", meta.retryAfterRaw]] as const).flatMap(([k, v]) => (v ? [[k, v] as const] : [])), body: body && body.length > 0 ? body : null });
      const challenge = meta.mitigation.toLowerCase() === "challenge";
      const retryAfterMs = parseRetryAfterHeader(meta.retryAfterRaw);
      if (status === 404 && item.allowNotFound) {
        responses.push({
          kind: "not_found",
          attemptId: item.attemptId,
          receivedAt,
        });
        continue;
      }
      if (status === 200 && body !== null) {
        responses.push({
          kind: "ok",
          attemptId: item.attemptId,
          receivedAt,
          body,
        });
        continue;
      }
      if (status === 429 || (status >= 500 && status <= 599)) {
        responses.push({ kind: "retry_single" });
        continue;
      }
      responses.push({
        kind: "error",
        error: new PypHttpStatusError(status, { challenge, retryAfterMs }),
      });
    }
    return responses;
  } finally {
    await Promise.allSettled(
      prepared.map((item) => rm(item.outputPath, { force: true })),
    );
  }
}

function directSession(state: DirectState): PypSession {
  const decodeAndRecordPage = async (
    storeCode: string,
    location: PypLocation,
    pageNumber: number,
    response: CurlResponse,
  ): Promise<PypPageFetchResult> => {
    if (response.kind === "not_found") {
      return { kind: "not_found", storeCode, pageNumber };
    }
    const oneBasedPage = pageNumber + 1;
    const page = parsePypInventoryPageHtml(response.body.toString("utf8"), {
      storeCode,
      slug: location.slug,
      pageNumber: oneBasedPage,
    });
    await recordPypNativeResponse(() => ({
      attemptId: response.attemptId,
      receivedAt: response.receivedAt,
      body: new Uint8Array(response.body),
      kind: "page",
      yard: storeCode,
      page: pageNumber,
    }));
    return { kind: "page", page };
  };

  const fetchInventoryPage = (storeCode: string, pageNumber: number) =>
    Effect.tryPromise({
      try: async (): Promise<PypPageFetchResult> => {
        const location = state.locationByCode.get(storeCode);
        if (!location) {
          throw new Error(
            `PYP store ${storeCode} is not in the loaded directory`,
          );
        }
        const oneBasedPage = pageNumber + 1;
        const path = `${API_ENDPOINTS.PYP_YARD_INVENTORY}/${location.encodedSlug}?page=${oneBasedPage}`;
        const response = await request(state, path, {
          headers: [
            "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
            "Accept-Language: en-US,en;q=0.9",
            `Referer: ${state.baseUrl}${API_ENDPOINTS.PYP_YARD_INVENTORY}/${location.encodedSlug}`,
          ],
          yard: /^[a-zA-Z0-9_-]{1,128}$/.test(storeCode)
            ? storeCode
            : undefined,
          // Speculative lookahead pages after page 1 may land past the final page (HTTP 404).
          allowNotFound: pageNumber > 0,
        });
        return decodeAndRecordPage(storeCode, location, pageNumber, response);
      },
      catch: (cause) => new PypSessionError({ phase: "fetch", cause }),
    });

  const fetchInventoryPages = (
    storeCode: string,
    pageNumbers: readonly number[],
  ): Effect.Effect<
    readonly Either.Either<PypPageFetchResult, PypSessionError>[]
  > =>
    Effect.gen(function* () {
      if (pageNumbers.length <= 1 || observingPassivePypCalls()) {
        return yield* Effect.forEach(
          pageNumbers,
          (pageNumber) =>
            fetchInventoryPage(storeCode, pageNumber).pipe(Effect.either),
          { concurrency: Math.max(1, pageNumbers.length) },
        );
      }
      const location = state.locationByCode.get(storeCode);
      if (!location) {
        const error = new PypSessionError({
          phase: "fetch",
          cause: new Error(
            `PYP store ${storeCode} is not in the loaded directory`,
          ),
        });
        return pageNumbers.map(() => Either.left(error));
      }
      const headers = [
        "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language: en-US,en;q=0.9",
        `Referer: ${state.baseUrl}${API_ENDPOINTS.PYP_YARD_INVENTORY}/${location.encodedSlug}`,
      ];
      const yard = /^[a-zA-Z0-9_-]{1,128}$/.test(storeCode)
        ? storeCode
        : undefined;
      const items: BatchRequestItem[] = pageNumbers.map((pageNumber) => ({
        pageNumber,
        path: `${API_ENDPOINTS.PYP_YARD_INVENTORY}/${location.encodedSlug}?page=${pageNumber + 1}`,
        allowNotFound: pageNumber > 0,
      }));
      const rawResults = yield* Effect.tryPromise({
        try: () => requestBatchOnce(state, items, { headers, yard }),
        catch: (cause) => new PypSessionError({ phase: "fetch", cause }),
      }).pipe(Effect.either);

      if (rawResults._tag === "Left") {
        return pageNumbers.map(() => Either.left(rawResults.left));
      }

      const outcomes: Either.Either<PypPageFetchResult, PypSessionError>[] = [];
      let retryFailure: PypSessionError | null = null;
      for (let index = 0; index < pageNumbers.length; index++) {
        const pageNumber = pageNumbers[index];
        const raw = rawResults.right[index];
        if (pageNumber === undefined || !raw || raw.kind === "retry_single") {
          if (retryFailure !== null) {
            outcomes.push(Either.left(retryFailure));
            continue;
          }
          const retried = yield* fetchInventoryPage(
            storeCode,
            pageNumber ?? 0,
          ).pipe(Effect.either);
          if (retried._tag === "Left") retryFailure = retried.left;
          outcomes.push(retried);
          continue;
        }
        if (raw.kind === "error") {
          const sessionError = new PypSessionError({
            phase: "fetch",
            cause: raw.error,
          });
          if (retryFailure === null) retryFailure = sessionError;
          outcomes.push(Either.left(sessionError));
          continue;
        }
        const decoded = yield* Effect.tryPromise({
          try: () => decodeAndRecordPage(storeCode, location, pageNumber, raw),
          catch: (cause) => new PypSessionError({ phase: "fetch", cause }),
        }).pipe(Effect.either);
        outcomes.push(decoded);
      }
      return outcomes;
    });

  return {
    get locations() {
      return state.locations;
    },
    fetchInventoryPage,
    fetchInventoryPages,
  };
}

export function acquireDirectPypSession(
  options: { baseUrl?: string; temporaryRoot?: string } = {},
): Effect.Effect<PypSession, PypSessionError, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        openDirectState({
          baseUrl: options.baseUrl ?? API_ENDPOINTS.PYP_BASE,
          temporaryRoot: options.temporaryRoot ?? tmpdir(),
        }),
      catch: (cause) => new PypSessionError({ phase: "open", cause }),
    }),
    (state) =>
      Effect.tryPromise({
        try: () => rm(state.directory, { recursive: true, force: true }),
        catch: toError,
      }).pipe(Effect.catchAll(() => Effect.void)),
  ).pipe(Effect.map(directSession));
}
