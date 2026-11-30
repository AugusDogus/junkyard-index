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

type Transport = "browser" | "http";
type TrafficRow = {
  readonly utcDay: number;
  readonly host: string;
  readonly transport: Transport;
  readonly outcome: CrawlOutcome;
  readonly count: number;
};

export class CrawlTraffic {
  readonly #rows = new Map<string, TrafficRow>();

  rows(): readonly TrafficRow[] {
    return [...this.#rows.values()];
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
