import { execFile, type ExecFileException } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Sentry from "@sentry/nextjs";
import { Effect, Scope } from "effect";
import { API_ENDPOINTS } from "~/lib/constants";
import type { Location } from "~/lib/types";
import { crawlTraffic, type CrawlTraffic } from "./crawl-traffic";
import { PypSessionError } from "./errors";
import {
  decodePypFilterResponse,
  decodePypLocations,
  type PypFilterResponse,
} from "./pyp-api";

export interface PypSession {
  readonly locations: Location[];
  fetchFilterPage(
    storeCode: string,
    pageNumber: number,
    pageSize: number,
  ): Effect.Effect<PypFilterResponse, PypSessionError>;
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

function recordCurlAttempt(
  traffic: CrawlTraffic,
  url: string,
  yard: string | undefined,
  startedAt: number,
  metadata: string,
  receivedBody: boolean,
) {
  const host = URL.parse(url)?.hostname;
  if (!host) return;
  const [code, requestBytes, mitigation] = metadata.split("\t");
  const status = Number(code);
  const answered = Number.isInteger(status) && status >= 200 && status <= 599;
  // A killed process may omit write-out. A partial response body still proves a send.
  const sent = Number(requestBytes) > 0 || receivedBody;
  if (!answered && !sent) return;
  const settle = traffic.dispatch(host, "http", startedAt, yard);
  if (answered) {
    settle({
      kind: "response",
      status,
      challenge: mitigation?.trim().toLowerCase() === "challenge",
    });
  }
}

async function requestOnce(
  context: CurlContext,
  path: string,
  headers: string[],
  yard?: string,
): Promise<string> {
  const url = `${context.baseUrl}${path}`;
  const traffic = crawlTraffic.getStore();
  const startedAt = Date.now();
  const args = [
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
    `%{stderr}${STATUS_MARKER}%{http_code}${traffic ? "\t%{size_request}\t%header{cf-mitigated}" : ""}`,
    url,
  ];
  const { error, body, stderr } = await new Promise<{
    error: ExecFileException | null;
    body: string;
    stderr: string;
  }>((resolve) => {
    execFile(
      "curl",
      args,
      { timeout: 50_000, maxBuffer: 8 * 1024 * 1024 },
      (error, body, stderr) => resolve({ error, body, stderr }),
    );
  });
  // curl writes metadata even on transfer errors. Keep it off the body channel
  // and out of retry diagnostics, which can reach logs.
  const [diagnostic = "", metadata = ""] = stderr.split(STATUS_MARKER, 2);
  if (traffic)
    recordCurlAttempt(traffic, url, yard, startedAt, metadata, body.length > 0);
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
  return body;
}

async function request(
  context: CurlContext,
  path: string,
  headers: string[],
  yard?: string,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestOnce(context, path, headers, yard);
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
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function readJsonArray(html: string, start: number): unknown {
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
      if (depth === 0) return JSON.parse(html.slice(start, index + 1));
    }
  }
  throw new Error("PYP location list did not close");
}

export function parsePypDirectoryHtml(html: string): {
  csrfToken: string;
  locations: Location[];
} {
  const tokenInput = (html.match(/<input\b[^>]*>/gi) ?? []).find((tag) =>
    /\bname\s*=\s*["']__RequestVerificationToken["']/i.test(tag),
  );
  const csrfToken = tokenInput?.match(/\bvalue\s*=\s*["']([^"']+)["']/i)?.[1];
  if (!csrfToken) throw new Error("PYP inventory page omitted CSRF token");

  const assignment = /\bvar\s+_locationList\s*=\s*/.exec(html);
  if (!assignment) throw new Error("PYP inventory page omitted location list");
  const locations = decodePypLocations(
    readJsonArray(html, assignment.index + assignment[0].length),
  );
  if (locations.length < 20) {
    throw new Error(
      `PYP direct inventory page returned ${locations.length} valid locations; expected at least 20`,
    );
  }
  return { csrfToken, locations };
}

async function loadDirectory(context: CurlContext): Promise<{
  csrfToken: string;
  locations: Location[];
}> {
  await rm(context.cookieFile, { force: true });
  const html = await request(context, API_ENDPOINTS.LOCATION_PAGE, [
    "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language: en-US,en;q=0.9",
    `Referer: ${context.baseUrl}/`,
  ]);
  return parsePypDirectoryHtml(html);
}

async function openDirectState(options: {
  baseUrl: string;
  temporaryRoot: string;
}): Promise<DirectState> {
  const directory = await mkdtemp(join(options.temporaryRoot, "pyp-direct-"));
  const context = {
    baseUrl: options.baseUrl,
    cookieFile: join(directory, "cookies.txt"),
  };
  try {
    const directoryData = await loadDirectory(context);
    return { directory, ...context, ...directoryData };
  } catch (cause) {
    await rm(directory, { recursive: true, force: true });
    throw cause;
  }
}

function directSession(state: DirectState): PypSession {
  const fetchRawFilterPage = (
    storeCode: string,
    pageNumber: number,
    pageSize: number,
  ) =>
    Effect.tryPromise({
      try: async (): Promise<unknown> => {
        const query = new URLSearchParams({
          store: storeCode,
          filter: "",
          page: String(pageNumber),
          pageSize: String(pageSize),
        });
        const body = await request(
          state,
          `${API_ENDPOINTS.PYP_FILTER_INVENTORY}?${query}`,
          [
            "Accept: application/json",
            "Accept-Language: en-US,en;q=0.9",
            `Referer: ${state.baseUrl}${API_ENDPOINTS.LOCATION_PAGE}`,
            "X-Requested-With: XMLHttpRequest",
            `RequestVerificationToken: ${state.csrfToken}`,
          ],
          /^[a-zA-Z0-9_-]{1,128}$/.test(storeCode) ? storeCode : undefined,
        );
        return JSON.parse(body);
      },
      catch: (cause) => new PypSessionError({ phase: "fetch", cause }),
    });

  return {
    get locations() {
      return state.locations;
    },
    fetchFilterPage: (storeCode, pageNumber, pageSize) =>
      fetchRawFilterPage(storeCode, pageNumber, pageSize).pipe(
        Effect.flatMap((raw) =>
          Effect.try({
            try: (): PypFilterResponse => decodePypFilterResponse(raw),
            catch: (cause) => new PypSessionError({ phase: "fetch", cause }),
          }),
        ),
      ),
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
