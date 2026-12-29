import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  TransportFailure,
  type HeaderRecord,
  type TransportAdapter,
  type TransportFetchRequest,
  type TransportRawResponse,
} from "./transport.ts";

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = new Set(["authorization", "proxy-authorization", "x-api-key", "cookie"]);

class CurlAdapterError {
  constructor(readonly failure: TransportFailure) {}
}

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function parseHeaderBlocks(raw: string) {
  const normalized = raw.replaceAll("\r\n", "\n");

  const blocks = normalized
    .split(/\n{2,}/u)
    .map((block) => block.trim())
    .filter((block) => /^HTTP\/\d(?:\.\d)?\s+\d{3}\b/iu.test(block));

  const lastBlock = blocks.at(-1);

  if (lastBlock === undefined) {
    return null;
  }

  const lines = lastBlock.split("\n");
  const statusLine = lines[0] ?? "";
  const statusMatch = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/iu.exec(statusLine);

  if (!statusMatch?.[1]) {
    return null;
  }

  const status = Number(statusMatch[1]);
  const headers: Record<string, string> = {};
  const setCookies: string[] = [];

  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");

    if (colon <= 0) continue;

    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (key === "set-cookie") {
      setCookies.push(value);
      headers[key] = headers[key] !== undefined ? `${headers[key]}, ${value}` : value;
    } else {
      headers[key] = headers[key] !== undefined ? `${headers[key]}, ${value}` : value;
    }
  }

  return { status, headers, setCookies };
}

async function execCurlSingleHop(input: {
  readonly url: string;
  readonly method: "GET" | "POST" | "HEAD";
  readonly headers: HeaderRecord;
  readonly body?: string | undefined;
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
  readonly signal: AbortSignal;
  readonly headerPath: string;
  readonly curlBinary: string;
}) {
  const maxTimeSec = Math.max(1, Math.ceil(input.timeoutMs / 1_000));

  const args: string[] = [
    "--disable",
    "--globoff",
    "--proto",
    "=http,https",
    "--silent",
    "--show-error",
    "--max-time",
    String(maxTimeSec),
    "--dump-header",
    input.headerPath,
  ];

  if (input.method === "HEAD") {
    args.push("--head");
  } else if (input.method !== "GET") {
    args.push("--request", input.method);
  }

  for (const [key, value] of Object.entries(input.headers)) {
    if (key.toLowerCase() === "user-agent") {
      args.push("--user-agent", value);
    } else {
      args.push("--header", `${key}: ${value}`);
    }
  }

  if (input.body !== undefined) {
    args.push("--data-binary", "@-");
  }

  args.push("--url", input.url);

  const { exitCode, stdoutChunks, totalBytes, truncated, stderrText } = await new Promise<{
    readonly exitCode: number | null;
    readonly stdoutChunks: readonly Buffer[];
    readonly totalBytes: number;
    readonly truncated: boolean;
    readonly stderrText: string;
  }>((resolve, reject) => {
    const child = spawn(input.curlBinary, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const chunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let bytes = 0;
    let bodyTruncated = false;
    let settled = false;

    const onAbort = () => {
      child.kill("SIGKILL");
    };

    if (input.signal.aborted) {
      onAbort();
    } else {
      input.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk: Buffer) => {
      if (bodyTruncated) return;

      bytes += chunk.byteLength;

      if (bytes > input.maxBodyBytes) {
        bodyTruncated = true;
        child.kill("SIGKILL");

        return;
      }

      chunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 16) stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      input.signal.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      input.signal.removeEventListener("abort", onAbort);
      resolve({
        exitCode: code,
        stdoutChunks: chunks,
        totalBytes: bytes,
        truncated: bodyTruncated,
        stderrText: Buffer.concat(stderrChunks).toString("utf8").trim(),
      });
    });

    child.stdin.on("error", () => undefined);

    if (input.body !== undefined) {
      child.stdin.end(input.body);
    } else {
      child.stdin.end();
    }
  });

  if (truncated) {
    throw new CurlAdapterError(
      TransportFailure.TruncatedBody({
        url: input.url,
        detail: `Body exceeded ${input.maxBodyBytes} B (${totalBytes} B).`,
      }),
    );
  }

  if (input.signal.aborted || exitCode === 28) {
    throw new CurlAdapterError(
      TransportFailure.Timeout({
        url: input.url,
        detail: `curl timed out after ${input.timeoutMs} ms.`,
      }),
    );
  }

  if (exitCode !== 0) {
    const detail = stderrText.split("\n").at(-1)?.slice(0, 200) ?? "";

    throw new CurlAdapterError(
      TransportFailure.NetworkError({
        url: input.url,
        detail: `curl exited with code ${String(exitCode ?? "unknown")}${detail.length > 0 ? `: ${detail}` : ""}.`,
      }),
    );
  }

  const headerRaw = await readFile(input.headerPath, "utf8");
  const parsed = parseHeaderBlocks(headerRaw);

  if (parsed === null) {
    throw new CurlAdapterError(
      TransportFailure.NetworkError({
        url: input.url,
        detail: `curl response omitted HTTP status header for ${input.url}.`,
      }),
    );
  }

  return {
    status: parsed.status,
    headers: parsed.headers,
    setCookies: parsed.setCookies,
    body: input.method === "HEAD" ? "" : Buffer.concat(stdoutChunks).toString("utf8"),
    bytes: input.method === "HEAD" ? 0 : totalBytes,
  };
}

export interface CurlTransportOptions {
  readonly curlBinary?: string | undefined;
  readonly temporaryRoot?: string | undefined;
}

/**
 * Container-only (Node/Bun) `curl` transport adapter for origins that challenge
 * Bun/undici TLS fingerprints with `403 cf-mitigated: challenge` while serving
 * `200` to `curl`. Keep this module out of Cloudflare Worker bundles.
 */
export function createCurlTransportAdapter(options: CurlTransportOptions = {}): TransportAdapter {
  const curlBinary = options.curlBinary ?? "curl";
  const temporaryRoot = options.temporaryRoot ?? tmpdir();

  return {
    kind: "curl",
    name: "curl",
    send: (req: TransportFetchRequest): Effect.Effect<TransportRawResponse, TransportFailure> =>
      Effect.tryPromise({
        try: async (fiberSignal) => {
          const signal = AbortSignal.any([req.signal, fiberSignal]);
          const tempDir = await mkdtemp(join(temporaryRoot, "engine-curl-"));

          try {
            let { url, method, body, headers } = req;
            const initialHost = parseUrl(url)?.host.toLowerCase() ?? null;

            for (let hop = 0; hop <= 5; hop += 1) {
              const headerPath = join(tempDir, `headers-${hop}.txt`);

              const hopRes = await execCurlSingleHop({
                url,
                method,
                headers,
                body,
                timeoutMs: req.timeoutMs,
                maxBodyBytes: req.maxBodyBytes,
                signal,
                headerPath,
                curlBinary,
              });

              if (!REDIRECTS.has(hopRes.status)) {
                return {
                  status: hopRes.status,
                  finalUrl: url,
                  headers: hopRes.headers,
                  setCookies: hopRes.setCookies,
                  body: hopRes.body,
                  bytes: hopRes.bytes,
                };
              }

              const loc = hopRes.headers.location ?? null;

              if (req.followRedirects === false) {
                const target = loc !== null ? (URL.parse(loc, url)?.href ?? loc) : url;

                throw new CurlAdapterError(
                  TransportFailure.HttpError({
                    status: hopRes.status,
                    url: target,
                    detail: `Blocked HTTP ${hopRes.status} redirect from ${url}${loc !== null ? ` to ${target}` : ""}.`,
                  }),
                );
              }

              if (loc === null || hop === 5) {
                throw new CurlAdapterError(
                  TransportFailure.HttpError({
                    status: hopRes.status,
                    url: loc ?? url,
                    detail: `Redirect error from ${url}.`,
                  }),
                );
              }

              const nextUrl = new URL(loc, url).href;

              if ((parseUrl(nextUrl)?.host.toLowerCase() ?? null) !== initialHost) {
                if (req.allowCrossHostRedirect !== true) {
                  throw new CurlAdapterError(
                    TransportFailure.HttpError({
                      status: hopRes.status,
                      url: nextUrl,
                      detail: `Blocked cross-host redirect to ${nextUrl}.`,
                    }),
                  );
                }

                headers = Object.fromEntries(
                  Object.entries(headers).filter(([k]) => !SENSITIVE_HEADERS.has(k.toLowerCase())),
                );
              }

              if (hopRes.status === 303) {
                method = "GET";
                body = undefined;
              }

              url = nextUrl;
            }

            throw new CurlAdapterError(
              TransportFailure.NetworkError({ url: req.url, detail: "No HTTP response." }),
            );
          } finally {
            await rm(tempDir, { recursive: true, force: true });
          }
        },
        catch: (cause) =>
          cause instanceof CurlAdapterError
            ? cause.failure
            : req.signal.aborted
              ? TransportFailure.Timeout({
                  url: req.url,
                  detail: `curl timed out after ${req.timeoutMs} ms.`,
                })
              : TransportFailure.NetworkError({
                  url: req.url,
                  detail: cause instanceof Error ? cause.message : String(cause),
                }),
      }),
  };
}
