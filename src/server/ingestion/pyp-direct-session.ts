import { isUtf8 } from "node:buffer";
import { execFile, type ExecFileException } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as Sentry from "@sentry/nextjs";
import { Effect, Scope } from "effect";
import { z } from "zod/v4";
import { API_ENDPOINTS } from "~/lib/constants";
import type { Location } from "~/lib/types";
import { crawlTraffic, type CrawlTraffic } from "./crawl-traffic";
import { PypSessionError } from "./errors";
import {
  decodePypFilterResponse,
  decodePypLocations,
  type PypFilterResponse,
} from "./pyp-api";
import {
  observingPypCalls,
  recordPypCall,
  type PypCurlCall,
} from "./pyp-field-step";
import { activePypPermit } from "./pyp-permit";
import { ProviderCapacityDeferred } from "./provider-chunk-clock";
import { recordPypNativeResponse } from "./pyp-native-observer";

export type PypSessionFailure = PypSessionError | ProviderCapacityDeferred;

export interface PypSession {
  readonly locations: Location[];
  fetchFilterPage(
    storeCode: string,
    pageNumber: number,
    pageSize: number,
  ): Effect.Effect<PypFilterResponse, PypSessionFailure>;
}

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const STATUS_MARKER = "\n__PYP_HTTP_STATUS__";
const RETRYABLE_CURL_CODES = new Set([6, 7, 18, 28, 35, 52, 55, 56, 92]);
const RETRY_DELAYS_MS = [1_000, 2_000] as const;

class RetryablePypRequestError extends Error {}

interface CurlContext {
  baseUrl: string;
  cookieFile: string;
}

interface CurlResponse {
  attemptId: string;
  receivedAt: number;
  body: Buffer;
}

interface DirectState extends CurlContext {
  directory: string;
  csrfToken: string;
  locations: Location[];
}

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function curlFailure({ code }: ExecFileException, stderr: string): Error {
  const detail = stderr.trim().split("\n").at(-1)?.slice(0, 200);
  const message = `PYP direct HTTP request failed (curl exit ${String(code ?? "unknown")})${detail ? `: ${detail}` : ""}. Check PYP access from this runtime.`;
  return typeof code === "number" && RETRYABLE_CURL_CODES.has(code)
    ? new RetryablePypRequestError(message)
    : new Error(message);
}

const curlHeaders = z.record(z.string(), z.array(z.string()));

function readCurlHeaders(raw: string | undefined) {
  if (!raw) return null;
  try {
    return curlHeaders.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

function recordCurlAttempt(
  traffic: CrawlTraffic | undefined,
  call: Pick<PypCurlCall, "attemptId" | "startedAt" | "finishedAt">,
  url: string,
  yard: string | undefined,
  metadata: string,
  body: Buffer,
  error: ExecFileException | null,
) {
  const target = new URL(url);
  const [code, size, rawHeaders] = metadata.split("\t", 3);
  const headers = readCurlHeaders(rawHeaders);
  const retryAfter = headers?.["retry-after"] ?? [];
  const headerChallenge = headers?.["cf-mitigated"]?.some(
    (value) => value.trim().toLowerCase() === "challenge",
  );
  const html = body.subarray(0, 8192).toString("utf8");
  const challenge =
    headerChallenge === true ||
    (/^\s*</u.test(html) &&
      /<title[^>]*>\s*(?:just a moment|access denied|attention required)|\/cdn-cgi\/challenge-platform\//iu.test(
        html,
      ));
  const requestBytes = size && /^\d+$/.test(size) ? Number(size) : null;
  const status = code && /^[2-5]\d\d$/.test(code) ? Number(code) : null;
  const sent = status !== null || (requestBytes ?? 0) > 0 || body.length > 0;
  const settledBeforeSend =
    requestBytes === 0 && (error?.code === 6 || error?.code === 7);
  const evidence = {
    ...call,
    host: target.hostname,
    yard: yard ?? null,
    page: target.searchParams.has("page")
      ? Number(target.searchParams.get("page"))
      : null,
    requestBytes,
    status,
    challenge,
    retryAfter: retryAfter[0] ?? null,
    physical: sent ? "sent" : settledBeforeSend ? "unsent" : "unknown",
    failed: error !== null,
  } satisfies PypCurlCall;
  recordPypCall(evidence);
  if (traffic && sent) {
    const settle = traffic.dispatch(
      target.hostname,
      "http",
      call.startedAt,
      yard,
    );
    if (status !== null) settle({ kind: "response", status, challenge });
  }
  return {
    evidence,
    completeHeaders: headers !== null && retryAfter.length <= 1,
  };
}

async function requestOnce(
  context: CurlContext,
  path: string,
  headers: string[],
  signal: AbortSignal,
  yard?: string,
): Promise<CurlResponse> {
  const url = `${context.baseUrl}${path}`;
  const traffic = crawlTraffic.getStore();
  const permit = activePypPermit();
  const observe =
    traffic !== undefined || observingPypCalls() || permit !== undefined;
  const attemptId = randomUUID();
  const args = [
    // One process represents one send. Avoid libcurl's HTTP/2 stream retries
    // on the independently metered and baseline paths.
    ...(permit || observingPypCalls() ? ["--disable", "--http1.1"] : []),
    "--max-time",
    "45",
    "--silent",
    "--show-error",
    "--cookie",
    context.cookieFile,
    "--cookie-jar",
    context.cookieFile,
    "--user-agent",
    USER_AGENT,
    ...headers.flatMap((header) => ["--header", header]),
    "--write-out",
    `%{stderr}${STATUS_MARKER}%{http_code}${observe ? "\t%{size_request}\t%{header_json}" : ""}`,
    url,
  ];
  const expires = await permit?.admit({
    id: attemptId,
    url,
    yard: yard ?? null,
    signal,
  });
  if (signal.aborted || (expires !== undefined && performance.now() >= expires))
    throw new Error(
      "PYP grant " +
        attemptId +
        " expired before curl started. No yard request was sent. Reconcile the pending attempt.",
    );
  const startedAt = Date.now();
  const { error, body, stderr } = await new Promise<{
    error: ExecFileException | null;
    body: Buffer;
    stderr: Buffer;
  }>((resolve) => {
    execFile(
      "curl",
      args,
      {
        timeout: 50_000,
        maxBuffer: 8 * 1024 * 1024,
        encoding: "buffer",
        signal,
      },
      (error, body, stderr) => resolve({ error, body, stderr }),
    );
  });
  // curl writes metadata even on transfer errors. Keep it off the body channel
  // and out of retry diagnostics, which can reach logs.
  const receivedAt = Date.now();
  const [diagnostic = "", metadata = ""] = stderr
    .toString("utf8")
    .split(STATUS_MARKER, 2);
  const observed = observe
    ? recordCurlAttempt(
        traffic,
        { attemptId, startedAt, finishedAt: receivedAt },
        url,
        yard,
        metadata,
        body,
        error,
      )
    : null;
  if (permit && observed) {
    const { evidence, completeHeaders } = observed;
    if (
      evidence.physical === "unknown" ||
      (evidence.status !== null && !completeHeaders)
    )
      throw new Error(
        "PYP transfer " +
          attemptId +
          " lacks a conclusive curl observation. Reconcile the pending attempt before another send.",
      );
    await permit.finish(
      attemptId,
      evidence.status !== null
        ? {
            kind: "response",
            status: evidence.status,
            challenge: evidence.challenge,
            retryAfter: evidence.retryAfter,
          }
        : { kind: evidence.physical === "unsent" ? "unsent" : "unanswered" },
    );
    if (evidence.challenge || evidence.status === 403)
      throw new ProviderCapacityDeferred({
        provider: "PYP",
        detail: "the response activated the shared block cooldown",
      });
  }
  if (error) throw curlFailure(error, diagnostic);
  const [status] = metadata.split("\t", 1);
  if (!status || !/^\d{3}$/.test(status))
    throw new Error("PYP curl response omitted HTTP status");
  if (status !== "200") {
    const message = `PYP direct HTTP request returned status ${status}`;
    throw status === "429" || /^5\d\d$/.test(status)
      ? new RetryablePypRequestError(message)
      : new Error(message);
  }
  return { attemptId, receivedAt, body };
}

async function request(
  context: CurlContext,
  path: string,
  headers: string[],
  signal: AbortSignal,
  yard?: string,
): Promise<CurlResponse> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestOnce(context, path, headers, signal, yard);
    } catch (cause) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (!(cause instanceof RetryablePypRequestError) || delay === undefined) {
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
      await sleep(delay, undefined, { signal });
    }
  }
}

function readJsonArray(html: string, start: number): string {
  if (html[start] !== "[") throw new Error("PYP location list is not an array");
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < html.length; index++) {
    const char = html[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "[") depth++;
    else if (char === "]") {
      depth--;
      if (depth === 0) return html.slice(start, index + 1);
    }
  }
  throw new Error("PYP location list did not close");
}

export function parsePypDirectoryHtml(html: string) {
  const tokenInput = (html.match(/<input\b[^>]*>/gi) ?? []).find((tag) =>
    /\bname\s*=\s*["']__RequestVerificationToken["']/i.test(tag),
  );
  const csrfToken = tokenInput?.match(/\bvalue\s*=\s*["']([^"']+)["']/i)?.[1];
  if (!csrfToken) throw new Error("PYP inventory page omitted CSRF token");

  const assignment = /\bvar\s+_locationList\s*=\s*/.exec(html);
  if (!assignment) throw new Error("PYP inventory page omitted location list");
  const locationJson = readJsonArray(
    html,
    assignment.index + assignment[0].length,
  );
  const locations = decodePypLocations(JSON.parse(locationJson));
  if (locations.length < 20) {
    throw new Error(
      `PYP direct inventory page returned ${locations.length} valid locations; expected at least 20`,
    );
  }
  return { csrfToken, locations, locationJson };
}

async function loadDirectory(
  context: CurlContext,
  signal: AbortSignal,
): Promise<{
  csrfToken: string;
  locations: Location[];
}> {
  await rm(context.cookieFile, { force: true });
  const response = await request(
    context,
    API_ENDPOINTS.LOCATION_PAGE,
    [
      "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "Accept-Language: en-US,en;q=0.9",
      `Referer: ${context.baseUrl}/`,
    ],
    signal,
  );
  const { csrfToken, locations, locationJson } = parsePypDirectoryHtml(
    response.body.toString("utf8"),
  );
  await recordPypNativeResponse(() => {
    // Only a lossless decode reproduces the native array bytes. The new
    // allocation deliberately keeps the HTML and session token inaccessible.
    if (!isUtf8(response.body)) throw new Error("PYP directory is not UTF-8");
    return {
      kind: "directory",
      attemptId: response.attemptId,
      receivedAt: response.receivedAt,
      body: new TextEncoder().encode(locationJson),
    };
  });
  return { csrfToken, locations };
}

async function openDirectState(options: {
  baseUrl: string;
  temporaryRoot: string;
  signal: AbortSignal;
}): Promise<DirectState> {
  const directory = await mkdtemp(join(options.temporaryRoot, "pyp-direct-"));
  const context = {
    baseUrl: options.baseUrl,
    cookieFile: join(directory, "cookies.txt"),
  };
  try {
    const directoryData = await loadDirectory(context, options.signal);
    return { directory, ...context, ...directoryData };
  } catch (cause) {
    await rm(directory, { recursive: true, force: true });
    throw cause;
  }
}

function directSession(state: DirectState): PypSession {
  const fetchFilterPage = (
    storeCode: string,
    pageNumber: number,
    pageSize: number,
  ) =>
    Effect.tryPromise({
      try: async (signal): Promise<PypFilterResponse> => {
        const query = new URLSearchParams({
          store: storeCode,
          filter: "",
          page: String(pageNumber),
          pageSize: String(pageSize),
        });
        const response = await request(
          state,
          `${API_ENDPOINTS.PYP_FILTER_INVENTORY}?${query}`,
          [
            "Accept: application/json",
            "Accept-Language: en-US,en;q=0.9",
            `Referer: ${state.baseUrl}${API_ENDPOINTS.LOCATION_PAGE}`,
            "X-Requested-With: XMLHttpRequest",
            `RequestVerificationToken: ${state.csrfToken}`,
          ],
          signal,
          /^[a-zA-Z0-9_-]{1,128}$/.test(storeCode) ? storeCode : undefined,
        );
        const parsed = decodePypFilterResponse(
          JSON.parse(response.body.toString("utf8")),
        );
        if (parsed.Success)
          await recordPypNativeResponse(() => ({
            attemptId: response.attemptId,
            receivedAt: response.receivedAt,
            body: new Uint8Array(response.body),
            kind: "page",
            yard: storeCode,
            page: pageNumber,
          }));
        return parsed;
      },
      catch: (cause) => pypSessionFailure("fetch", cause),
    });

  return {
    get locations() {
      return state.locations;
    },
    fetchFilterPage,
  };
}

function pypSessionFailure(
  phase: "open" | "fetch",
  cause: unknown,
): PypSessionFailure {
  return cause instanceof ProviderCapacityDeferred
    ? cause
    : new PypSessionError({ phase, cause });
}

export function acquireDirectPypSession(
  options: { baseUrl?: string; temporaryRoot?: string } = {},
): Effect.Effect<PypSession, PypSessionFailure, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: (signal) =>
        openDirectState({
          baseUrl: options.baseUrl ?? API_ENDPOINTS.PYP_BASE,
          temporaryRoot: options.temporaryRoot ?? tmpdir(),
          signal,
        }),
      catch: (cause) => pypSessionFailure("open", cause),
    }),
    (state) =>
      Effect.tryPromise({
        try: () => rm(state.directory, { recursive: true, force: true }),
        catch: toError,
      }).pipe(Effect.catchAll(() => Effect.void)),
  ).pipe(Effect.map(directSession));
}
