import { Config, Effect, Redacted, Schema } from "effect";
import { captureLog, LogsResponse } from "./algolia-log.ts";
import { CaptureFailed } from "./private-capture.ts";
import { ArchivedLog } from "./shadow-log-page.ts";
import { sanitizedLog } from "./hourly-shadow-log.ts";
import { ShadowBucket } from "./shadow-log-window.ts";

import { observationPeriod } from "./search-observation-period.ts";

export const WINDOW_START = observationPeriod.start;
export const HOUR_MS = 3_600_000;
export const WINDOW_END = WINDOW_START + 48 * HOUR_MS;
export const EXPIRES = observationPeriod.expires;
const overlap = 601_000;

type LogBrackets = { lower: typeof ArchivedLog.Type | null; upper: typeof ArchivedLog.Type | null };

const fail = (message: string) => new CaptureFailed({ message });
const toIso = (t: number) => new Date(t).toISOString();

function fetchText(url: string, init: RequestInit, operation: string) {
  return Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        redirect: "error",
      });

      if (!response.ok) throw Error("Invalid response");

      return response.text();
    },
    catch: () => fail(operation + " failed. Retry this bucket before expiry."),
  });
}

export function logInterval(index: number) {
  return {
    from: WINDOW_START + index * HOUR_MS - overlap,
    to: WINDOW_START + (index + 1) * HOUR_MS + overlap,
  };
}

export function readLogSlice(index: number, read = fetchText) {
  return Effect.gen(function* () {
    const app = yield* Config.String("NEXT_PUBLIC_ALGOLIA_APP_ID"),
      key = yield* Config.Redacted("ALGOLIA_WRITE_API_KEY");

    if (!/^[a-z0-9]+$/iu.test(app)) return yield* fail("Invalid project Algolia application ID.");

    const { from, to } = logInterval(index);

    const edges: LogBrackets = { lower: null, upper: null };

    let physicalPages = 0,
      archivedRows = 0,
      pageLimitReached = false;

    const collected = [];

    for (let page = 0; page < 3; page++) {
      const text = yield* read(
        "https://" + app + ".algolia.net/1/logs?type=query&length=1000&offset=" + page * 1000,
        { headers: { "x-algolia-application-id": app, "x-algolia-api-key": Redacted.value(key) } },
        "Algolia GET /1/logs",
      );

      const raw = yield* Schema.decodeUnknownEffect(LogsResponse)(text).pipe(
        Effect.mapError(() => fail("Malformed Algolia logs response.")),
      );

      if (raw.logs.length > 1000)
        return yield* fail("Algolia returned more rows than the requested page limit.");
      physicalPages++;
      archivedRows += raw.logs.length;

      const projected = yield* Effect.try({
        try: () => raw.logs.map(captureLog),
        catch: () => fail("Invalid Algolia log URL."),
      });

      const entries = yield* Schema.decodeUnknownEffect(Schema.Array(ArchivedLog))(projected).pipe(
        Effect.mapError(() => fail("Malformed Algolia timestamp or metadata.")),
      );

      for (const log of entries) {
        const t = Date.parse(log.timestamp);

        if (t < from) {
          if (!edges.lower || Date.parse(edges.lower.timestamp) < t) edges.lower = log;
        } else if (t >= to) {
          if (!edges.upper || Date.parse(edges.upper.timestamp) > t) edges.upper = log;
        } else collected.push(sanitizedLog(log));
      }

      if (edges.lower || raw.logs.length < 1000) break;
      pageLimitReached = page === 2;
    }

    if (edges.lower) collected.push(sanitizedLog(edges.lower));

    if (edges.upper) collected.push(sanitizedLog(edges.upper));

    return {
      from: toIso(from),
      to: toIso(to),
      capturedAt: toIso(Date.now()),
      physicalPages,
      archivedRows,
      lowerBracket: edges.lower?.timestamp ?? null,
      upperBracket: edges.upper?.timestamp ?? null,
      pageLimitReached,
      logs: collected,
    };
  });
}

const RedisResult = Schema.Struct({
  result: Schema.Tuple([
    Schema.Array(Schema.String).check(Schema.isMaxLength(64)),
    Schema.Array(Schema.Union([Schema.String, Schema.Int])).check(Schema.isMaxLength(10)),
  ]),
});

const limitKey = Schema.Literals(["batch", "capacity", "invalid", "oversized", "clock"]);
const record = Schema.fromJsonString(ShadowBucket.fields.records.value);

// The keys, command and expiry window are fixed to this project's observations.
// Redis performs one atomic read of the list and counters.
export function readRedisBucket(index: number, read = fetchText) {
  return Effect.gen(function* () {
    const origin = yield* Config.String("UPSTASH_REDIS_REST_URL"),
      token = yield* Config.Redacted("UPSTASH_REDIS_REST_TOKEN");

    if (!/^https:\/\/[a-z0-9-]+\.upstash\.io\/?$/u.test(origin))
      return yield* fail("Invalid Upstash Redis HTTPS project endpoint.");
    const prefix = "junkyard-index:rewrite:buyer-shadow:v1:{" + WINDOW_START + ":" + index + "}";
    const script = "return {redis.call('LRANGE',KEYS[1],0,63),redis.call('HGETALL',KEYS[2])}";

    const text = yield* read(
      origin,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + Redacted.value(token),
          "content-type": "application/json",
        },
        body: JSON.stringify(["EVAL", script, 2, prefix + ":records", prefix + ":counts"]),
      },
      "Read private Redis observation bucket",
    );

    const {
      result: [items, counters],
    } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RedisResult))(text).pipe(
      Effect.mapError(() => fail("Malformed Redis response.")),
    );

    const records = yield* Effect.forEach(items, (raw) =>
      Schema.decodeUnknownEffect(record)(raw, { onExcessProperty: "error" }).pipe(
        Effect.mapError(() => fail("A stored receipt failed the reviewed shadow schema.")),
      ),
    );

    const limits = { batch: 0, capacity: 0, invalid: 0, oversized: 0, clock: 0 };
    const seen = new Set<string>();

    for (let i = 0; i < counters.length; i += 2) {
      const key = counters[i],
        value = counters[i + 1];

      if (
        !Schema.is(limitKey)(key) ||
        value === undefined ||
        !/^\d+$/u.test(String(value)) ||
        !Number.isSafeInteger(Number(value)) ||
        seen.has(key)
      )
        return yield* fail("Invalid collector counter.");
      seen.add(key);
      limits[key] = Number(value);
    }

    const bucket = yield* Schema.decodeUnknownEffect(ShadowBucket)({
      records,
      limits,
      coverage: {},
    }).pipe(Effect.mapError(() => fail("Accepted-batch counter disagrees with the stored list.")));

    return { capturedAt: toIso(Date.now()), bucket };
  });
}
