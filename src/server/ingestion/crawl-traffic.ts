import { AsyncLocalStorage } from "node:async_hooks";
import { IngestionProxy } from "./ingestion-proxy";

type ResponseOutcome = {
  readonly kind: "response";
  readonly status: number;
  readonly challenge: boolean;
};
export type CrawlOutcome =
  | ResponseOutcome
  | { readonly kind: "unanswered" }
  | { readonly kind: "cached" };

type TimedAttempt = {
  readonly utcDay: number;
  readonly host: string;
  readonly transport: "http";
  readonly yard: "bristol" | "tulsa";
  readonly count: 1;
  outcome: CrawlOutcome;
  timing: [number, number | null];
};

type Transport = "browser" | "http";
type TrafficRow = {
  readonly utcDay: number;
  readonly host: string;
  readonly yard?: string;
  readonly transport: Transport;
  readonly outcome: CrawlOutcome;
  readonly count: number;
};

export class CrawlTraffic {
  readonly #attempts: TimedAttempt[] = [];
  readonly #rows = new Map<string, TrafficRow>();

  rows(): readonly (TrafficRow | TimedAttempt)[] {
    return [
      ...this.#rows.values(),
      ...this.#attempts.map(
        (r): TimedAttempt => ({ ...r, timing: [r.timing[0], r.timing[1]] }),
      ),
    ];
  }

  /** Keep one report's worth of physical timings per chunk. Excess sends still count. */
  timedDispatch(host: string, yard: TimedAttempt["yard"], sentAt: number) {
    if (this.#attempts.length === 256)
      return { settle: this.dispatch(host, "http", sentAt) };
    const row: TimedAttempt = {
      utcDay: Math.floor(sentAt / 86_400_000),
      host,
      transport: "http",
      yard,
      count: 1,
      outcome: { kind: "unanswered" },
      timing: [sentAt, null],
    };
    this.#attempts.push(row);
    return {
      settle(outcome: CrawlOutcome) {
        row.outcome = outcome;
      },
      finish(at: number) {
        if (row.timing[1] === null && at >= sentAt) row.timing[1] = at;
      },
    };
  }

  /** Begin at dispatch so a reset or missing response still costs one request. */
  dispatch(
    host: string,
    transport: Transport,
    timestamp = Date.now(),
    yard?: string,
  ) {
    const utcDay = Math.floor(timestamp / 86_400_000);
    const unanswered = { kind: "unanswered" } as const;
    const dimensions = { utcDay, host, transport, ...(yard && { yard }) };
    this.#count(dimensions, unanswered, 1);
    let settled = false;
    return (outcome: CrawlOutcome) => {
      if (settled) return;
      settled = true;
      this.#count(dimensions, unanswered, -1);
      this.#count(dimensions, outcome, 1);
    };
  }

  #count(
    dimensions: Omit<TrafficRow, "count" | "outcome">,
    outcome: CrawlOutcome,
    delta: number,
  ) {
    const key = JSON.stringify([dimensions, outcome]);
    const count = (this.#rows.get(key)?.count ?? 0) + delta;
    if (count === 0) this.#rows.delete(key);
    else this.#rows.set(key, { ...dimensions, outcome, count });
  }
}

export const crawlTraffic = new AsyncLocalStorage<CrawlTraffic>();

const requestYard = new AsyncLocalStorage<{ origin: string; code: string }>();

export type RefusalRetry = {
  /** The caller's deadline for the request, including any resend. */
  readonly timeoutMs: number;
  readonly delayMs?: number;
};

/** Bind the connector's yard to this fetch only. Reuse the normal transport,
 * including its redirects and retries, and keep other origins host-only. When
 * `proxy` is provided, routes only this fetch through Bun's per-request proxy
 * and redacts any proxy credentials from thrown errors. `retryRefusal` resends
 * a refused read once through a fresh proxy session; leave it unset when the
 * caller changes sessions itself. */
export async function fetchCrawlDocument(
  url: string,
  init: RequestInit,
  yard?: string,
  proxy?: string,
  retryRefusal?: RefusalRetry,
) {
  const trimmedProxy = IngestionProxy.forRequest(proxy);
  return withCrawlYard(url, yard, async () => {
    if (!trimmedProxy) return fetch(url, init);
    let sentProxy = retryRefusal
      ? IngestionProxy.sessionAfterRefusals(trimmedProxy)
      : trimmedProxy;
    const redact = (cause: unknown) =>
      IngestionProxy.redactError(
        IngestionProxy.redactError(cause, sentProxy),
        trimmedProxy,
      );
    const send = (to: string) => {
      sentProxy = to;
      return fetch(url, IngestionProxy.requestInit(init, to));
    };
    const startedAt = Date.now();
    try {
      const response = await send(sentProxy).catch((cause: unknown) => {
        if (
          init.signal?.aborted ||
          !IngestionProxy.isTransientTunnelError(cause)
        )
          throw cause;
        return send(IngestionProxy.rotateStickySession(sentProxy) ?? sentProxy);
      });
      if (
        !retryRefusal ||
        !IngestionProxy.isRetryableRefusal(init.method ?? "GET", response)
      )
        return response;
      // Without room to wait and send again, the caller gets the refusal
      // rather than a timeout. The resend is assumed to take as long.
      const delayMs =
        retryRefusal.delayMs ?? IngestionProxy.REFUSAL_RETRY_DELAY_MS;
      const elapsedMs = Date.now() - startedAt;
      if (retryRefusal.timeoutMs - elapsedMs <= delayMs + elapsedMs)
        return response;
      const next = IngestionProxy.replaceRefusedSession(
        trimmedProxy,
        sentProxy,
      );
      if (next === undefined) return response;
      await response.body?.cancel().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      init.signal?.throwIfAborted();
      return await send(next);
    } catch (cause) {
      throw redact(cause);
    }
  });
}

export function withCrawlYard<T>(
  url: string,
  yard: string | undefined,
  send: () => T,
): T {
  if (!yard || !crawlTraffic.getStore()) return send();
  return requestYard.run({ origin: new URL(url).origin, code: yard }, send);
}

export function crawlYardForOrigin(origin: string) {
  const yard = requestYard.getStore();
  return yard?.origin === origin ? yard.code : undefined;
}
// Pooled sockets may dispatch outside the originating fetch context.
export const bristolRequestOrigin = new AsyncLocalStorage<string>();
