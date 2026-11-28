import type { EndRequest, Requester, Response } from "@algolia/client-common";
import { z } from "zod";

/**
 * Remembers each search inside the browser's multi-query calls, so a search
 * the tab already ran (or is running) is answered without another billed
 * call. Algolia bills every HTTP call, and the client's own response cache
 * only matches whole bodies: the page often repeats one search in a smaller
 * body, because `withSearchCountsCache` leaves out counts it already has
 * (after Back, a plan or capability remount, or a mode switch). This sits
 * below that cache, at the requester, where the bodies are plain JSON.
 *
 * Answers also go to `localStorage` for the same five minutes, so a reload
 * or a new tab repeating a search does not call Algolia again (sessionStorage
 * would miss new tabs). Stored entries hold only search results, which are
 * public inventory, keyed by the search and the secured key's restrictions;
 * the key itself is never stored. The search text is already in the page URL
 * and browser history. Entries older than five minutes are never served and
 * are removed at the next stored write.
 *
 * Five minutes bounds this memo only: the client's own response cache above
 * it keeps whole-body answers, including ones restored from storage, until
 * the tab's key renews.
 */
const LIFETIME_MS = 5 * 60_000;
const MAX_ENTRIES = 100;
const STORAGE_KEY = "junkyard-index:search-answers:v1";
const MAX_STORED_ENTRIES = 40;
/**
 * In UTF-16 code units. WebKit counts two bytes each against its per-site
 * quota, so this leaves room for the site's other storage.
 */
const MAX_STORED_BYTES = 500_000;

export type SearchAnswerStorage = Pick<
  globalThis.Storage,
  "getItem" | "setItem"
>;

const storedSchema = z.array(
  z.tuple([z.string(), z.object({ savedAt: z.number(), result: z.unknown() })]),
);
type Stored = { savedAt: number; result: unknown };

/** Saved within five minutes, and not later than now (a clock set back). */
function isFresh(entry: { savedAt: number }, nowMs: number): boolean {
  return entry.savedAt <= nowMs && nowMs - entry.savedAt < LIFETIME_MS;
}

const multiQueryBody = z
  .object({ requests: z.array(z.record(z.string(), z.unknown())) })
  .passthrough();
const multiQueryAnswer = z
  .object({ results: z.array(z.unknown()) })
  .passthrough();

type Outcome = { kind: "answered"; result: unknown } | { kind: "failed" };

/** JSON with object keys sorted, so equal searches share one key. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object" && value !== null)
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * What a secured key limits (indices, filters such as hidden sources, the
 * free plan's page cap, the visitor's token), without its signature or
 * `validUntil`, so keys renewed with the same limits share answers. Null for
 * a key that is not secured.
 */
function restrictionsOf(apiKey: string): string | null {
  let decoded: string;
  try {
    decoded = atob(apiKey);
  } catch {
    return null;
  }
  if (!/^[0-9a-f]{64}./.test(decoded)) return null;
  const params = new URLSearchParams(decoded.slice(64));
  params.delete("validUntil");
  params.sort();
  return params.toString();
}

/**
 * The call's path, its query string and API key header with the key replaced
 * by its restrictions, and whether those restrictions were readable (only
 * then may the answers be stored). Retries go to other hosts and agent
 * segments do not change results, so both are left out.
 */
function scopeOf(request: EndRequest): { scope: string; storable: boolean } {
  const url = new URL(request.url);
  const query = new URLSearchParams(url.search);
  const apiKey =
    query.get("x-algolia-api-key") ?? request.headers["x-algolia-api-key"];
  query.delete("x-algolia-api-key");
  query.delete("x-algolia-agent");
  query.sort();
  const restrictions = apiKey === undefined ? "" : restrictionsOf(apiKey);
  return {
    scope: [
      url.pathname,
      query.toString(),
      restrictions ?? `key:${apiKey ?? ""}`,
    ].join("\n"),
    storable: restrictions !== null && restrictions !== "",
  };
}

/** Reads and writes stored answers; storage failures only lose the cache. */
function storedAnswers(
  storage: () => SearchAnswerStorage | undefined,
  now: () => number,
) {
  // One call looks up each of its searches; parse the same text once.
  let last: { raw: string; entries: z.infer<typeof storedSchema> } | null =
    null;
  const read = (): [string, Stored][] => {
    try {
      const raw = storage()?.getItem(STORAGE_KEY);
      if (!raw) return [];
      if (last?.raw !== raw) {
        const parsed = storedSchema.safeParse(parseJson(raw));
        if (!parsed.success) return [];
        last = { raw, entries: parsed.data };
      }
      const nowMs = now();
      return last.entries.flatMap(([key, entry]): [string, Stored][] =>
        isFresh(entry, nowMs) && entry.result !== undefined
          ? [[key, { savedAt: entry.savedAt, result: entry.result }]]
          : [],
      );
    } catch {
      return [];
    }
  };
  return {
    get(key: string): Stored | undefined {
      return read().find(([stored]) => stored === key)?.[1];
    },
    /** Stores one call's answers in a single write. */
    put(added: [string, Stored][]): void {
      if (added.length === 0) return;
      const replaced = new Set(added.map(([key]) => key));
      const newestFirst = read()
        .filter(([key]) => !replaced.has(key))
        .concat(added)
        .sort(([, a], [, b]) => b.savedAt - a.savedAt)
        .slice(0, MAX_STORED_ENTRIES);
      // Keep the newest answers that fit, serializing each one once.
      const kept: [string, Stored][] = [];
      const parts: string[] = [];
      let length = 2;
      for (const entry of newestFirst) {
        const part = JSON.stringify(entry);
        const grown = length + part.length + (parts.length > 0 ? 1 : 0);
        if (grown > MAX_STORED_BYTES) break;
        kept.push(entry);
        parts.push(part);
        length = grown;
      }
      kept.reverse();
      const text = `[${parts.reverse().join(",")}]`;
      try {
        const target = storage();
        if (!target) return;
        target.setItem(STORAGE_KEY, text);
        // The next call's lookups read this text back; skip reparsing it.
        last = { raw: text, entries: kept };
      } catch {
        /* Full or blocked storage keeps the in-memory memo only. */
      }
    },
  };
}

function isMultiQuery(request: EndRequest): request is EndRequest & {
  data: string;
} {
  return (
    request.method === "POST" &&
    request.data !== undefined &&
    new URL(request.url).pathname === "/1/indexes/*/queries"
  );
}

function answered(
  response: Response,
  sentCount: number,
): z.infer<typeof multiQueryAnswer> | null {
  if (response.isTimedOut || response.status < 200 || response.status >= 300)
    return null;
  const parsed = multiQueryAnswer.safeParse(parseJson(response.content));
  return parsed.success && parsed.data.results.length === sentCount
    ? parsed.data
    : null;
}

function create(
  base: Requester,
  options: {
    now?: () => number;
    /** Browser storage shared across reloads and tabs; may throw. */
    storage?: () => SearchAnswerStorage | undefined;
  } = {},
): Requester {
  const now = options.now ?? (() => Date.now());
  const stored = storedAnswers(options.storage ?? (() => undefined), now);
  const settled = new Map<string, Stored>();
  const inFlight = new Map<string, Promise<Outcome>>();

  const keep = (key: string, entry: Stored) => {
    settled.delete(key);
    settled.set(key, entry);
    if (settled.size > MAX_ENTRIES) {
      const oldest = settled.keys().next();
      if (!oldest.done) settled.delete(oldest.value);
    }
  };
  const remember = (answers: [string, unknown][], storable: boolean) => {
    const savedAt = now();
    const entries = answers.map(([key, result]): [string, Stored] => [
      key,
      { savedAt, result },
    ]);
    for (const [key, entry] of entries) keep(key, entry);
    if (storable)
      stored.put(entries.filter(([, entry]) => entry.result !== undefined));
  };
  const known = (
    key: string,
    storable: boolean,
  ): Promise<Outcome> | undefined => {
    const entry = settled.get(key);
    if (entry && isFresh(entry, now()))
      return Promise.resolve({ kind: "answered", result: entry.result });
    if (entry) settled.delete(key);
    const pending = inFlight.get(key);
    if (pending || !storable) return pending;
    const saved = stored.get(key);
    if (!saved) return undefined;
    keep(key, saved);
    return Promise.resolve({ kind: "answered", result: saved.result });
  };

  return {
    async send(request) {
      if (!isMultiQuery(request)) return base.send(request);
      const body = multiQueryBody.safeParse(parseJson(request.data));
      if (!body.success) return base.send(request);
      const { requests, ...rest } = body.data;
      const { scope: callScope, storable } = scopeOf(request);
      const scope = `${callScope}\n${stableJson(rest)}\n`;
      const searches = requests.map((inner) => {
        const key = scope + stableJson(inner);
        return { inner, key, reused: known(key, storable) };
      });
      const reused = searches.map((search) => search.reused);
      const missing = searches.filter((search) => !search.reused);

      let sent: Promise<Response> | null = null;
      if (missing.length > 0) {
        const call = base.send(
          missing.length === requests.length
            ? request
            : {
                ...request,
                data: JSON.stringify({
                  ...rest,
                  requests: missing.map(({ inner }) => inner),
                }),
              },
        );
        sent = call;
        const outcomes = call.then(
          (response) => answered(response, missing.length),
          () => null,
        );
        missing.forEach(({ key }, index) => {
          const outcome = outcomes.then((answer): Outcome => {
            const result = answer?.results[index];
            return answer ? { kind: "answered", result } : { kind: "failed" };
          });
          inFlight.set(key, outcome);
          void outcome.then(() => {
            if (inFlight.get(key) === outcome) inFlight.delete(key);
          });
        });
        // Runs before the in-flight entries above are cleared, so a lookup
        // in between finds the answer settled.
        void outcomes.then((answer) => {
          if (answer)
            remember(
              missing.map(({ key }, index) => [key, answer.results[index]]),
              storable,
            );
        });
      }

      const response = sent ? await sent : null;
      if (response && missing.length === requests.length) return response;
      const answer = response ? answered(response, missing.length) : null;
      // A refused or unreadable call goes back to the client as it came.
      if (response && !answer) return response;

      let next = 0;
      const results: unknown[] = [];
      for (const outcome of reused) {
        if (!outcome) {
          results.push(answer?.results[next++]);
          continue;
        }
        const shared = await outcome;
        // The call this search shared failed; send the whole body itself.
        if (shared.kind === "failed") return base.send(request);
        results.push(shared.result);
      }
      return {
        status: response?.status ?? 200,
        isTimedOut: false,
        content: JSON.stringify({ ...answer, results }),
      };
    },
  };
}

export const SearchRequestMemo = {
  create,
  STORAGE_KEY,
  MAX_STORED_ENTRIES,
  MAX_STORED_BYTES,
} as const;
