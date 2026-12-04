import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { buyerHourFixture } from "./buyer-hour-fixture.ts";
import { digest, requestDigest } from "./candidate-slot.ts";
import { newestReplay, planCandidateRequests } from "./hourly-candidate-plan.ts";
import { sanitizedLog } from "./hourly-shadow-log.ts";
import { windowFromBuckets } from "./hourly-shadow-window.ts";

import { ShadowBucket } from "./shadow-log-window.ts";

const future = "3b9273e6-f19e-4095-92df-1cc362cf9caa";
const legacy = ["d4ca41e0-0adf-48ff-978b-e01bee7105b6", "8ffd47db-5177-4349-8ffa-547381e6416f"];

test("binds both request and scan bytes to the operator-verified newest Worker", async () => {
  const h = buyerHourFixture(0);
  const record = h.redis.bucket.records[0];
  const page = record?.submission.pages[0];
  const log = h.logs.logs[0];

  if (!record || !page || !log) throw Error("Missing buyer fixture");
  const names = ["vehicles", "vehicles_newest"];

  const pages = names.map((indexName, ordinal) => ({
    ...page,
    ordinal,
    request: { ...page.request, indexName, query: "" },
  }));

  const bucket = {
    ...h.redis.bucket,
    records: [{ ...record, submission: { ...record.submission, batchSize: 2, pages } }],
  };

  const window = await Effect.runPromise(
    windowFromBuckets(new Map([[0, Schema.decodeUnknownSync(ShadowBucket)(bucket)]])),
  );

  const logs = [
    sanitizedLog({
      ...log,
      requestBody: JSON.stringify({ requests: pages.map((p) => p.request) }),
      responseBody: JSON.stringify({
        results: pages.map(() => ({
          page: 0,
          hitsPerPage: 24,
          nbHits: 1,
          exhaustiveNbHits: true,
          hits: [{ objectID: "1FTPW14596K123456" }],
        })),
      }),
    }),
  ];

  const plan = (version: string, approved = future) =>
    Effect.runPromise(planCandidateRequests(window, logs, 0, newestReplay(version, approved)));

  const sorted = await plan(future);

  const primary = sorted.requests[0],
    newest = sorted.requests[1];

  if (!primary || !newest) throw Error("Expected both replica and primary slots");

  const fields =
    '"makes":[],"models":[],"yardNames":[],"service":null,"earliestArrival":null,"minimumYear":null,"maximumYear":null';

  for (const [request, predicate] of [
    [primary, '{"terms":[],' + fields],
    [newest, '{"terms":[],"sort":"newest",' + fields],
  ] as const) {
    expect(request.scanKey).toBe("[" + predicate + "},[]]");
    expect(requestDigest(request)).toBe(
      digest("[" + predicate + ',"page":0,"hitsPerPage":24},[]]'),
    );
  }

  for (const pin of legacy) {
    const old = await plan(pin, pin);
    expect(old.requests).toHaveLength(1);
    expect(old.requests[0]?.references).toHaveLength(2);
    expect(old.requests[0]?.scanKey).toBe(primary.scanKey);
  }

  for (const pin of ["7bad01e2-7251-42cd-b133-385ee9fb6daf", "invalid"]) {
    expect((await plan(pin, pin)).unavailable.map((r) => r.reason)).toEqual(["replica-sort"]);
  }

  expect((await plan(future, legacy[0])).unavailable.map((r) => r.reason)).toEqual([
    "replica-sort",
  ]);
});
