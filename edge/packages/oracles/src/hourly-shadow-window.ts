import { Schema } from "effect";
import { WINDOW_START, WINDOW_END } from "./hourly-shadow-inputs.ts";
import { ShadowBucket, ShadowExport } from "./shadow-log-window.ts";

const blankHour = {
  limits: { batch: 0, clock: 0, invalid: 0, capacity: 0, oversized: 0 },
  records: [],
  coverage: {},
};

export function windowFromBuckets(buckets: ReadonlyMap<number, typeof ShadowBucket.Type>) {
  return Schema.decodeUnknownEffect(ShadowExport)({
    version: 1,
    start: WINDOW_START,
    end: WINDOW_END,
    summary: { collectedHours: [...buckets.keys()] },
    hours: Array.from({ length: 48 }, (_, n) => buckets.get(n) ?? blankHour),
  });
}
