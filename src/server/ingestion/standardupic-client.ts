import { Effect } from "effect";
import { hasHttpPaginationLink } from "./provider-http-pagination";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";
import { STANDARDUPIC_CATALOG } from "./standardupic-yard-metadata";

export class StandardupicProviderError extends Error {
  readonly tag = "StandardupicProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Standard Auto Wreckers ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and retry from the pending checkpoint.`,
      { cause },
    );
  }
}

const serial = Effect.runSync(Effect.makeSemaphore(1));
export const standardupicRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep("1500 millis"))),
  );

const TRANSIENT_COOLDOWN = {
  delayMs: 5 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
} as const;

function parseRetryAfterMs(header: string | null): number {
  if (!header) return 0;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

function isAllowedCsvHost(hostname: string): boolean {
  return (
    hostname === "docs.google.com" ||
    hostname.endsWith(".googleusercontent.com")
  );
}

async function fetchDocument(
  url: string,
  expectedTypes: readonly string[],
  allowGoogleRedirect: boolean,
  label: string,
  signal: AbortSignal,
): Promise<string> {
  let currentUrl = url;
  for (let hop = 0; hop <= (allowGoogleRedirect ? 2 : 0); hop++) {
    const response = await fetch(currentUrl, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        "User-Agent": "Mozilla/5.0",
        "Cache-Control": "no-cache",
        Accept: expectedTypes.join(", "),
      },
    });

    if (
      allowGoogleRedirect &&
      response.status >= 300 &&
      response.status < 400
    ) {
      const location = response.headers.get("location");
      try {
        await response.body?.cancel();
      } catch {
        // Ignore body cancellation failure before following controlled redirect.
      }
      const next = location ? URL.parse(location, currentUrl) : null;
      if (
        !next ||
        next.protocol !== "https:" ||
        !isAllowedCsvHost(next.hostname)
      )
        throw new Error(
          `Standard Auto Wreckers CSV redirected to disallowed destination ${JSON.stringify(location)}`,
        );
      currentUrl = next.href;
      continue;
    }

    if (
      response.status === 429 ||
      response.status === 403 ||
      response.status >= 500
    ) {
      const retryAfterMs = parseRetryAfterMs(
        response.headers.get("retry-after"),
      );
      const cfRay = response.headers.get("cf-ray")?.trim();
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cleanup errors when deferring an upstream refusal.
      }
      throw new ProviderNotReadyDeferred({
        provider: "Standard Auto Wreckers",
        detail: `${label} returned HTTP ${response.status}${cfRay ? ` (cf-ray=${cfRay})` : ""}.`,
        cooldown: {
          ...TRANSIENT_COOLDOWN,
          delayMs: Math.max(TRANSIENT_COOLDOWN.delayMs, retryAfterMs),
        },
      });
    }

    const contentType = response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase();
    if (
      response.status !== 200 ||
      response.redirected ||
      response.headers.has("content-range") ||
      hasHttpPaginationLink(response.headers) ||
      !contentType ||
      !expectedTypes.includes(contentType)
    ) {
      const failure = new Error(
        `Expected complete HTTP200 (${expectedTypes.join(" or ")}) at ${label}; received HTTP${response.status} (${contentType ?? "unknown"})`,
      );
      try {
        await response.body?.cancel();
      } catch (cleanup) {
        throw new AggregateError(
          [failure, cleanup],
          failure.message + "; unread body cancellation also failed",
        );
      }
      throw failure;
    }

    return readIPullUPullResponseText(
      response,
      "Standard Auto Wreckers " + label,
      signal,
      4 * 1024 * 1024,
    );
  }
  throw new Error(
    `Standard Auto Wreckers exceeded controlled redirect limit at ${label}`,
  );
}

function runGuarded(
  operation: string,
  run: (signal: AbortSignal) => Promise<string>,
  gate: ProviderRequestGate,
): Effect.Effect<string, StandardupicProviderError | ProviderNotReadyDeferred> {
  return gate(
    Effect.suspend(() => {
      const lifetime = new AbortController();
      const deadline = AbortSignal.timeout(20_000);
      let pending: Promise<string> | null = null;
      return Effect.tryPromise({
        try: (interruption) => {
          pending = run(
            AbortSignal.any([lifetime.signal, deadline, interruption]),
          );
          return pending;
        },
        catch: (cause) =>
          cause instanceof ProviderNotReadyDeferred
            ? cause
            : new StandardupicProviderError(operation, cause),
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            lifetime.abort();
            if (pending)
              await pending.then(
                () => undefined,
                () => undefined,
              );
          }),
        ),
        Effect.timeoutFail({
          duration: "20 seconds",
          onTimeout: () =>
            new ProviderNotReadyDeferred({
              provider: "Standard Auto Wreckers",
              detail: `${operation} exceeded the 20-second request and body deadline.`,
              cooldown: TRANSIENT_COOLDOWN,
            }),
        }),
      );
    }),
  );
}

export function readStandardupicPage(
  gate: ProviderRequestGate = standardupicRequestGate,
) {
  return runGuarded(
    "inventory page " + STANDARDUPIC_CATALOG,
    (signal) =>
      fetchDocument(
        STANDARDUPIC_CATALOG,
        ["text/html"],
        false,
        STANDARDUPIC_CATALOG,
        signal,
      ),
    gate,
  );
}

export function readStandardupicCsv(
  csvUrl: string,
  gate: ProviderRequestGate = standardupicRequestGate,
) {
  return Effect.suspend(() => {
    const parsed = URL.parse(csvUrl);
    if (
      !parsed ||
      parsed.protocol !== "https:" ||
      parsed.hostname !== "docs.google.com" ||
      parsed.searchParams.get("output") !== "csv"
    )
      return Effect.fail(
        new StandardupicProviderError(
          "destination",
          "CSV URL is outside the verified published Google Sheets host",
        ),
      );
    return runGuarded(
      "published CSV",
      (signal) =>
        fetchDocument(
          parsed.href,
          ["text/csv", "text/plain"],
          true,
          "published UPIC CSV",
          signal,
        ),
      gate,
    );
  });
}
