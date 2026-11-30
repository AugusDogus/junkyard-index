import { expect, test } from "bun:test";
import { Schema } from "effect";
import { compareSsrAnswer } from "./ssr-answer.ts";
import { SsrArchive, isWholeObservedPage, matchSsrPages } from "./ssr-observed-pages.ts";
import { WINDOW_START, WINDOW_END, HOUR_MS } from "./hourly-shadow-inputs.ts";
import { ObservedPage } from "./shadow-observation-page.ts";

const sentAt = WINDOW_START + 3_000_000;
const ids = ["1FAFP40431F100001", "1FAFP40431F100002"];
const request = { indexName: "vehicles", query: "audi", hitsPerPage: 24 };

const page = Schema.decodeUnknownSync(ObservedPage)({
  ordinal: 0,
  request,
  effectivePage: 0,
  effectiveHitsPerPage: 24,
  total: 2,
  countPrecision: "exact",
  orderedVins: ids,
});

const item = {
  version: 1,
  path: "signed-in-ssr",
  sentAt,
  receivedAt: sentAt + 1,
  batch: {
    version: 1,
    kind: "paired",
    sentAt,
    grant: {
      credential: "unrestricted-server",
      tier: "lite",
      hiddenSources: [],
      visibleLimit: "unknown",
    },
    pages: [page],
    batchSize: 1,
    auxiliary: 0,
    outsidePanel: 0,
    invalidPages: 0,
    unknownGrant: 0,
    oversized: 0,
  },
};

const archive = (n: number) =>
  Schema.decodeUnknownSync(SsrArchive)({
    version: 1,
    start: WINDOW_START,
    end: WINDOW_END,
    hours: Array.from({ length: 48 }, (_, i) => ({
      from: WINDOW_START + i * HOUR_MS,
      capacity: 0,
      records: i === 0 ? Array.from({ length: n }, () => item) : [],
    })),
  });

const log = {
  timestamp: new Date(sentAt).toISOString(),
  signature: "fixture-log",
  method: "POST",
  pathname: "/1/indexes/*/queries",
  status: "200",
  requestBody: JSON.stringify({ requests: [request] }),
  responseBody: '{"results":[{"hits":[{"vin":"' + ids[0] + '",',
  requestHitCount: "2",
};

test("a trusted server answer can corroborate a uniquely identified clipped provider answer", () => {
  expect(matchSsrPages(archive(1), [log], [true])[0]?.reason).toBe("confirmed");
  expect(matchSsrPages(archive(1), [log], [false])[0]?.reason).toBe("incomplete-log-coverage");
  expect(matchSsrPages(archive(1), [{ ...log, requestBody: "" }], [true])[0]?.reason).toBe(
    "incomplete-reviewed-request",
  );
  expect(
    matchSsrPages(
      archive(1),
      [log, { ...log, signature: "another", requestBody: "", responseBody: "" }],
      [true],
    )[0]?.reason,
  ).toBe("ambiguous-log-row");
  expect(matchSsrPages(archive(2), [log], [true]).map((m) => m.reason)).toEqual([
    "ambiguous-log-row",
    "ambiguous-log-row",
  ]);
});

test("equal complete answers and an independent roster prove observed parity regardless of historical generation", () => {
  const comparison = { candidatePageVins: ids, candidateCount: 2, currentEligibilityAgrees: true };
  expect(isWholeObservedPage(page)).toBe(true);
  expect(compareSsrAnswer(page, true, comparison)).toMatchObject({
    status: "observed-page-matches",
    wholeQuery: true,
  });
  expect(
    compareSsrAnswer(page, true, { ...comparison, candidatePageVins: ids.toReversed() }),
  ).toMatchObject({ status: "unexplained-difference", orderingOnly: true });
  expect(
    compareSsrAnswer(page, true, { ...comparison, candidatePageVins: ids.slice(1) }),
  ).toMatchObject({ status: "unexplained-difference", missingFromCandidatePage: [ids[0]] });
  expect(compareSsrAnswer(page, true, { ...comparison, candidateCount: 3 }).status).toBe(
    "unexplained-difference",
  );
  expect(
    compareSsrAnswer(page, true, { ...comparison, currentEligibilityAgrees: false }).status,
  ).toBe("independent-roster-difference");
  expect(compareSsrAnswer(page, false, comparison).status).toBe("candidate-unverified");
  expect(isWholeObservedPage({ ...page, countPrecision: "estimated" })).toBe(false);
  expect(isWholeObservedPage({ ...page, total: 12 })).toBe(false);
  expect(compareSsrAnswer({ ...page, effectivePage: 1 }, true, comparison).wholeQuery).toBe(false);
});
