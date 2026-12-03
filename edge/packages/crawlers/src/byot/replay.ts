import { Effect, Schema } from "effect";
import { BYOT_ARRIVALS_URL, BYOT_QUERIES, BYOT_QUERY_KEYS, byotSearchUrl } from "./directory.ts";
import { BYOT_YARDS } from "./yard.ts";
import { ByotBucket, byotSnapshot } from "./snapshot.ts";
import {
  hashJson,
  InvalidMultiYardCensus,
  parseDocument,
  type ReadMultiYardDocument,
} from "../multi-yard/read.ts";

const Records = Schema.Array(Schema.Json).check(Schema.isMaxLength(4999));

const yardLength = Schema.makeFilter(
  (value: readonly object[] | readonly number[]) => value.length === BYOT_YARDS.length,
);

const parseArrivals = Schema.decodeUnknownSync(Schema.fromJsonString(Records));

const parseSearch = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      search_id: Schema.NullOr(Schema.Natural),
      data: Schema.Struct({ availableVehicles: Records, compatibleVehicles: Records }),
    }),
  ),
);

export const ByotEvidence = Schema.Struct({
  sweepStartedAt: Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  offset: Schema.Natural.check(Schema.isLessThan(BYOT_QUERIES.length)),
  cacheSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  priorRetired: Schema.Array(Schema.Array(ByotBucket)).check(yardLength),
  priorCounts: Schema.Array(Schema.Natural).check(yardLength),
  yardCounts: Schema.Array(Schema.Natural).check(yardLength),
});

export const BYOT_RUN_REQUESTS = BYOT_YARDS.length * (1 + BYOT_QUERIES.length);

export const replayByot = Effect.fnUntraced(function* (
  evidence: typeof ByotEvidence.Type,
  read: ReadMultiYardDocument,
) {
  const { offset, sweepStartedAt, cacheSha256, priorRetired, priorCounts, yardCounts } = evidence;
  const current = new Set(BYOT_QUERY_KEYS);
  const cache = priorRetired.map((entries) => [...entries]);

  for (const entries of cache) {
    if (
      new Set(entries.map((entry) => entry.query)).size !== entries.length ||
      entries.some(
        ({ query, checkedAt }) =>
          current.has(query) ||
          checkedAt > sweepStartedAt ||
          sweepStartedAt - checkedAt > 21 * 24 * 60 * 60 * 1000,
      )
    )
      return yield* new InvalidMultiYardCensus({
        message: "BYOT previous retired query evidence is stale or overlaps current controls.",
      });
  }

  const feeds: (readonly Schema.Json[])[] = [];

  for (const { code } of BYOT_YARDS) {
    const raw = yield* read(BYOT_ARRIVALS_URL, code);
    const parsed = yield* parseDocument(() => parseArrivals(raw));

    feeds.push(parsed);
  }

  for (let position = 0; position < BYOT_QUERIES.length; position++) {
    const index = (offset + position) % BYOT_QUERIES.length;
    const query = BYOT_QUERY_KEYS[index];

    if (!query)
      return yield* new InvalidMultiYardCensus({
        message: "BYOT search offset is outside its pinned directory.",
      });

    for (const [yardIndex, { code }] of BYOT_YARDS.entries()) {
      const buckets = cache[yardIndex];

      if (!buckets)
        return yield* new InvalidMultiYardCensus({
          message: "BYOT lacks the qualified yard's cache.",
        });

      const raw = yield* read(byotSearchUrl(code, index), code);
      const parsed = yield* parseDocument(() => parseSearch(raw, { onExcessProperty: "error" }));

      buckets.push({ query, checkedAt: sweepStartedAt, records: parsed.data.availableVehicles });
    }
  }

  if (hashJson(cache) !== cacheSha256)
    return yield* new InvalidMultiYardCensus({
      message: "BYOT original search bodies differ from the winning terminal cache.",
    });

  const snapshot = yield* parseDocument(() => byotSnapshot(feeds, cache, priorCounts));

  if (hashJson(snapshot.yardCounts) !== hashJson(yardCounts))
    return yield* new InvalidMultiYardCensus({
      message: "BYOT native yard counts differ from the winning terminal census.",
    });

  return snapshot;
});
