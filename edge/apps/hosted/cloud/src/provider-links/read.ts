import { createHash } from "node:crypto";
import { Clock, Effect, Result } from "effect";
import { admit, finish } from "../crawl-budget/authority.ts";
import type { Completion } from "../crawl-budget/protocol.ts";
import { ProviderLinkCheck, type LinkSample, type FetchedPage } from "./check.ts";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");

function stableId(key: string) {
  const hex = digest(key);

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "4" + hex.slice(13, 16),
    "a" + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}

const error = (
  url: string,
  message: string,
  reason: "network" | "timeout" = "network",
): FetchedPage => ({ kind: "error", requestedUrl: url, reason, message });

async function readBody(response: Response) {
  const reader = response.body?.getReader();

  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;

  try {
    for (;;) {
      const { value, done } = await reader.read();

      if (done) return text + decoder.decode();
      size += value.byteLength;

      if (size > 2_000_000) throw new Error("Provider response exceeded the 2 MB monitor limit.");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

async function receive(
  url: URL,
  requestedUrl: string,
  send: (url: URL, init: RequestInit) => Promise<Response>,
) {
  const response = await send(url, {
    redirect: "manual",
    credentials: "omit",
    signal: AbortSignal.timeout(20_000),
    headers: { "user-agent": "JunkyardIndex-LinkMonitor/1.0 (+https://junkyardindex.com)" },
  });

  const body = await readBody(response).catch(() => null);

  const page: Extract<FetchedPage, { kind: "page" }> = {
    kind: "page",
    requestedUrl,
    finalUrl: url.href,
    status: response.status,
    contentType: response.headers.get("content-type"),
    challengeHeader: response.headers.get("cf-mitigated") === "challenge",
    body: body ?? "",
  };

  return {
    page,
    incomplete: body === null,
    location: response.headers.get("location"),
    retryAfter: response.headers.get("retry-after"),
  };
}

export const readPage = (
  at: number,
  samples: readonly LinkSample[],
  key: string,
  href: string,
  send: (url: URL, init: RequestInit) => Promise<Response> = fetch,
) =>
  Effect.gen(function* () {
    const [sample] = samples;

    if (!sample) return error(href, "Missing source and yard attribution.");
    const localYards = [...new Set(samples.map((s) => s.locationCode))].sort();
    let url = URL.parse(href);
    const seen = new Set<string>();

    for (let hop = 0; hop < 6; hop++) {
      if (
        !url ||
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.port
      )
        return error(href, "Unsupported provider destination.");
      url.hash = "";

      if (seen.has(url.href)) return error(href, "Provider redirect loop.");
      seen.add(url.href);
      const started = yield* Clock.currentTimeMillis;
      const logicalKey = [at, sample.source, key, hop, url.href].join("\n");
      const id = stableId(logicalKey);
      const admission = { id, source: sample.source };

      // Grouped hosts require the exact method, URL and full set of yards.
      // The authority refuses the single-yard protocol on enrolled hosts.
      let permit = yield* admit("cloudflare", {
        ...admission,
        destination: { kind: "group", url, method: "GET", localYards },
        native: {
          runId: stableId("provider-links:" + at),
          logicalKeySha256: digest(logicalKey),
          requestBodySha256: digest(""),
        },
      });

      if (permit.decision === "defer" && localYards.length === 1)
        permit = yield* admit("cloudflare", {
          ...admission,
          destination: { kind: "inventory", url, localYard: sample.locationCode },
        });

      if (permit.decision !== "send")
        return error(href, "Shared crawl budget deferred this provider read.");
      let observation: Completion["outcome"] = { kind: "unanswered" };
      let result: FetchedPage = error(href, "Shared crawl grant expired before dispatch.");
      let redirect: URL | null = null;

      const target = url;

      if ((yield* Clock.currentTimeMillis) < started + permit.validForMs) {
        const received = yield* Effect.tryPromise(() => receive(target, href, send)).pipe(
          Effect.result,
        );

        if (Result.isSuccess(received)) {
          const { page, incomplete, location, retryAfter } = received.success;
          const verdict = ProviderLinkCheck.classifyHttp(sample, page);

          const blocked =
            verdict.outcome === "inconclusive" &&
            ["blocked", "rate_limited", "challenge"].includes(verdict.reason);

          const isRedirect = [301, 302, 303, 307, 308].includes(page.status) && location !== null;
          const challenge = verdict.outcome === "inconclusive" && verdict.reason === "challenge";

          if (isRedirect && !challenge) redirect = URL.parse(location, page.finalUrl);
          observation = {
            kind: "response",
            status: page.status,
            challenge,
            blocked: blocked && !isRedirect,
            retryAfter:
              retryAfter && retryAfter.length > 256 ? "invalid overlength Retry-After" : retryAfter,
          };
          result =
            incomplete && !blocked
              ? error(href, "Could not read the complete provider response.")
              : { ...page, challengeHeader: challenge };

          if (incomplete) redirect = null;
        } else {
          const cause = received.failure.cause;

          const timeout =
            cause instanceof Error &&
            (cause.name === "TimeoutError" || cause.name === "AbortError");

          result = error(
            href,
            timeout ? "Provider request timed out." : "Provider response could not be read.",
            timeout ? "timeout" : "network",
          );
        }
      }

      if (!(yield* finish("cloudflare", { id, outcome: observation })))
        return yield* Effect.fail(new Error("Conflicting provider-link completion for " + id));

      if (!redirect) return result;
      // Pacing also covers redirects back to the same host.
      yield* Effect.sleep("10 seconds");
      url = redirect;
    }

    return error(href, "Provider exceeded five redirects.");
  });
