import { expect, test } from "bun:test";
import { Effect } from "effect";
import { physicalTraffic } from "./load-traffic.ts";

test("counts physical sends, duplicate identities and inner operations separately", async () => {
  const base = {
    timestamp: "2026-11-27T04:59:59Z",
    signature: "same",
    pathname: "/1/indexes/*/queries",
    status: "200",
    disposition: "incomplete-request",
    observedSubqueryCount: 4,
  };

  const totals = await Effect.runPromise(
    physicalTraffic([
      base,
      base,
      {
        ...base,
        timestamp: "2026-11-27T05:00:00Z",
        disposition: "replayable",
        observedSubqueryCount: 1,
      },
      { ...base, pathname: "/1/indexes/vehicles/settings" },
    ]),
  );

  expect(totals).toMatchObject({
    physical: 3,
    batches: 3,
    complete: 1,
    incomplete: 2,
    multis: 2,
    inner: 9,
    ambiguous: 1,
    peakSecond: 2,
    peakMinute: 3,
    peakHour: 3,
  });
});
