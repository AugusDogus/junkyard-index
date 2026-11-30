import { AsyncLocalStorage } from "node:async_hooks";

type ResponseOutcome = {
  readonly kind: "response";
  readonly status: number;
  readonly challenge: boolean;
};
export type CrawlOutcome =
  | ResponseOutcome
  | { readonly kind: "unanswered" }
  | { readonly kind: "cached" };

type BristolAttempt = {
  readonly utcDay: number;
  readonly host: string;
  readonly transport: "http";
  readonly yard: "bristol";
  readonly count: 1;
  outcome: CrawlOutcome;
  timing: [number, number | null];
};

type Transport = "browser" | "http";
type TrafficRow = {
  readonly utcDay: number;
  readonly host: string;
  readonly transport: Transport;
  readonly outcome: CrawlOutcome;
  readonly count: number;
};

export class CrawlTraffic {
  readonly #attempts: BristolAttempt[] = [];
  readonly #rows = new Map<string, TrafficRow>();

  rows(): readonly (TrafficRow | BristolAttempt)[] {
    return [
      ...this.#rows.values(),
      ...this.#attempts.map(
        (r): BristolAttempt => ({ ...r, timing: [r.timing[0], r.timing[1]] }),
      ),
    ];
  }

  /** Keep one report's worth of physical timings per chunk. Excess sends still count. */
  bristolDispatch(host: string, sentAt: number) {
    if (this.#attempts.length === 256)
      return { settle: this.dispatch(host, "http", sentAt) };
    const row: BristolAttempt = {
      utcDay: Math.floor(sentAt / 86_400_000),
      host,
      transport: "http",
      yard: "bristol",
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
  dispatch(host: string, transport: Transport, timestamp = Date.now()) {
    const utcDay = Math.floor(timestamp / 86_400_000);
    const unanswered = { kind: "unanswered" } as const;
    this.#count(utcDay, host, transport, unanswered, 1);
    let settled = false;
    return (outcome: CrawlOutcome) => {
      if (settled) return;
      settled = true;
      this.#count(utcDay, host, transport, unanswered, -1);
      this.#count(utcDay, host, transport, outcome, 1);
    };
  }

  #count(
    utcDay: number,
    host: string,
    transport: Transport,
    outcome: CrawlOutcome,
    delta: number,
  ) {
    const key = JSON.stringify([utcDay, host, transport, outcome]);
    const count = (this.#rows.get(key)?.count ?? 0) + delta;
    if (count === 0) this.#rows.delete(key);
    else this.#rows.set(key, { utcDay, host, transport, outcome, count });
  }
}

export const crawlTraffic = new AsyncLocalStorage<CrawlTraffic>();

// Pooled sockets may dispatch outside the originating fetch context.
export const bristolRequestOrigin = new AsyncLocalStorage<string>();
