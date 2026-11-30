import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";

const Log = Schema.Struct({
  timestamp: Schema.String,
  signature: Schema.NonEmptyString,
  pathname: Schema.String,
  status: Schema.String,
  disposition: Schema.String,
  observedSubqueryCount: Schema.optionalKey(Schema.Int),
});

export const TrafficArchive = Schema.Array(Log);

const searchPaths = new Set(["/1/indexes/*/queries", "/1/indexes/vehicles/query"]);

export function physicalTraffic(rows: typeof TrafficArchive.Type) {
  return Effect.gen(function* () {
    const requests: number[] = [];
    const keys = new Set<string>();
    let complete = 0;
    let inner = 0;
    let unknownSizes = 0;
    let errors = 0;
    let ambiguous = 0;
    let multis = 0;
    let batches = 0;

    for (const row of rows) {
      if (!searchPaths.has(row.pathname)) continue;
      const at = Date.parse(row.timestamp);

      if (!Number.isSafeInteger(at))
        return yield* new CaptureFailed({ message: "Invalid physical search timestamp." });

      const key = row.timestamp + "/" + row.signature;

      if (keys.has(key)) ambiguous++;
      keys.add(key);
      requests.push(at);

      if (row.pathname === "/1/indexes/*/queries") batches++;

      if (row.status !== "200") errors++;

      if (row.disposition === "replayable") complete++;
      const n = row.observedSubqueryCount;

      if (n === undefined || n < 1) unknownSizes++;
      else {
        inner += n;

        if (n > 1) multis++;
      }
    }

    requests.sort((a, b) => a - b);

    const peak = (duration: number) => {
      let first = 0;
      let count = 0;

      for (const [last, instant] of requests.entries()) {
        while (instant - (requests[first] ?? instant) >= duration) first++;
        count = Math.max(count, last - first + 1);
      }

      return count;
    };

    return {
      physical: requests.length,
      batches,
      complete,
      incomplete: requests.length - complete,
      inner,
      unknownSizes,
      multis,
      errors,
      ambiguous,
      peakSecond: peak(1000),
      peakMinute: peak(60_000),
      peakHour: peak(3_600_000),
    };
  });
}
