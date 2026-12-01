import { expect, test } from "bun:test";
import { Effect } from "effect";
import { digest } from "./candidate-slot.ts";
import {
  judgeSearchReleaseCorpus,
  type SearchReleaseCorpusInput,
} from "./search-release-corpus.ts";
import type { CorpusFile } from "./search-release-corpus-data.ts";
import { parseRecordedRequest } from "./replay-request.ts";

const rawFile = <A>(value: A): CorpusFile => {
  const bytes = JSON.stringify(value);

  return { bytes, sha256: digest(bytes) };
};

const first = "1FTZX1729WKA87001",
  other = "1FTZX1729WKA87002";

const identity = { timestamp: "2026-11-27T11:45:04Z", signature: "1".repeat(40) };
const pathname = "/1/indexes/vehicles/query";
const req = JSON.stringify({ page: 0, hitsPerPage: 1 });

const recorded = {
  ...identity,
  disposition: "replayable",
  pathname,
  requestBody: req,
  requestExhaustiveNbHits: true,
  requestHitCount: "1",
  responseBody: JSON.stringify({ hits: [{ vin: first, objectID: first }], nbHits: 1 }),
};

const old = rawFile([recorded]);

const candidate = {
  ...identity,
  countPrecision: "exact",
  actual: 1,
  expected: 1,
  scanned: 1,
  missingEligibleVehicles: 0,
  unexpectedVehicles: 0,
  firstHitMatches: true,
  orderedIdsMatch: true,
};

function reference(row: typeof candidate): SearchReleaseCorpusInput {
  return { corpus: old, replay: rawFile({ results: [{ ...row, responseCountMatches: true }] }) };
}

test("collector measurements survive recovery and diagnostic deployment status stays separate", async () => {
  const data = await Effect.runPromise(judgeSearchReleaseCorpus(reference(candidate)));
  expect(data).toMatchObject({
    passed: 1,
    failed: 0,
    unknown: 0,
    live: false,
    observedAt: null,
    workerVersion: null,
  });
  expect(data.rows[0]?.response).toEqual({
    nbHits: 1,
    orderedVins: [first],
    eligibleSha256: digest(JSON.stringify([first])),
  });
  expect(data.rows[0]?.requestKey).toMatch(/^[0-9a-f]{64}$/u);

  const missing = await Effect.runPromise(
    judgeSearchReleaseCorpus(reference({ ...candidate, missingEligibleVehicles: 1 })),
  );

  expect(missing).toMatchObject({ passed: 0, failed: 1, unknown: 0 });
});

test("joins a historical tie to the two actual VINs and the measured offset", async () => {
  const spec = await Effect.runPromise(parseRecordedRequest(pathname, req));

  const inputs = {
    corpus: rawFile([
      {
        ...recorded,
        requestHitCount: "2",
        responseBody: JSON.stringify({ hits: [{ vin: first, objectID: first }], nbHits: 2 }),
      },
    ]),
    replay: rawFile({
      results: [
        {
          ...candidate,
          actual: 2,
          expected: 2,
          scanned: 2,
          firstHitMatches: false,
          orderedIdsMatch: false,
          responseCountMatches: true,
        },
      ],
    }),
    rosters: [
      {
        roster: rawFile({ ...identity, vins: [other, first] }),
        receipt: rawFile({
          ...identity,
          countPrecision: "exact",
          historical: 2,
          recordedCount: 2,
          indexed: 2,
          shared: 2,
          departed: 0,
          laterArrivals: 0,
          otherAdditions: 0,
          retainedOutsideResult: 0,
          scan: { n: 2, missing: 0, unexpected: 0 },
          missingRecordedIds: 0,
          recordedIds: 1,
        }),
      },
    ],
    ranks: rawFile([
      {
        ...identity,
        spec,
        historic: first,
        current: { vin: other, known: 1, arrival_ts: "10" },
        eligible: [{ vin: first, known: 1, arrival_ts: "10" }],
        seen: [],
      },
    ]),
    history: rawFile({
      results: [
        {
          ...identity,
          offset: 0,
          tiedAtOffset: 2,
          recordedEligible: true,
          candidateEligible: true,
          candidateRankAtOffset: true,
          recordedRankAtOffset: true,
        },
      ],
    }),
    pairs: rawFile([{ ...identity, first, actual: other }]),
  };

  const judged = await Effect.runPromise(judgeSearchReleaseCorpus(inputs));
  expect(judged.rows[0]?.response).toEqual({
    nbHits: 2,
    orderedVins: [other],
    eligibleSha256: digest('["' + first + '", "' + other + '"]'),
  });
  expect(judged.rows[0]?.kind).toBe("historical-tie");
  expect(judged).toMatchObject({ passed: 1, failed: 0, unknown: 0 });

  const otherPair = await Effect.runPromise(
    judgeSearchReleaseCorpus({
      ...inputs,
      pairs: rawFile([{ ...identity, first, actual: first }]),
    }),
  );

  expect(otherPair.rows[0]?.response).toBeNull();
  expect(otherPair).toMatchObject({ passed: 0, failed: 0, unknown: 1 });
});

test("preserves the absence of a full buyer response and identifies the historical baseline", async () => {
  const source = rawFile([
    {
      ...identity,
      requestExhaustiveNbHits: true,
      disposition: "replayable",
      pathname,
      requestBody: req,
      requestHitCount: "2",
      responseBody: '{"hits":[{"vin":"' + first + '",',
    },
  ]);

  const input = {
    corpus: source,
    replay: rawFile({
      results: [
        {
          ...candidate,
          actual: 2,
          expected: 2,
          scanned: 2,
          orderedIdsMatch: null,
          responseCountMatches: null,
        },
      ],
    }),
  };

  const report = await Effect.runPromise(judgeSearchReleaseCorpus(input));
  expect(report).toMatchObject({ passed: 0, unknown: 1 });
  expect(report.rows[0]?.reason).toBe("missing-recorded-page");
  await expect(
    Effect.runPromise(
      judgeSearchReleaseCorpus({ ...input, corpus: { bytes: source.bytes, sha256: old.sha256 } }),
    ),
  ).rejects.toThrow("historical search");
});

test("reconciles the archived VIN roster to its published inventory and request-time card scan", async () => {
  const roster = rawFile({ ...identity, vins: ["A", "B"] });

  const history = rawFile({
    ...identity,
    countPrecision: "exact",
    historical: 2,
    recordedCount: 2,
    indexed: 1,
    shared: 1,
    departed: 1,
    laterArrivals: 0,
    otherAdditions: 0,
    retainedOutsideResult: 0,
    scan: { n: 1, missing: 0, unexpected: 0 },
    missingRecordedIds: 0,
    recordedIds: 1,
  });

  const input = {
    corpus: rawFile([
      {
        ...recorded,
        requestHitCount: "2",
        responseBody: JSON.stringify({ hits: [{ vin: first, objectID: first }], nbHits: 2 }),
      },
    ]),
    replay: rawFile({
      results: [{ ...candidate, expected: 2, actual: 1, responseCountMatches: false, scanned: 1 }],
    }),
    rosters: [{ roster, receipt: history }],
  };

  const absent = await Effect.runPromise(judgeSearchReleaseCorpus(input));
  expect(absent.rows[0]?.reason).toBe("missing-historical-eligibility");

  const supported = await Effect.runPromise(
    judgeSearchReleaseCorpus({
      ...input,
      rosters: [{ roster: rawFile({ ...identity, vins: [first, "B"] }), receipt: history }],
    }),
  );

  expect(supported.rows[0]?.response).toEqual({
    nbHits: 1,
    orderedVins: [first],
    eligibleSha256: digest(JSON.stringify([first])),
  });
  expect(supported).toMatchObject({ passed: 1, failed: 0 });
});

test("ambiguous physical rows cannot reuse a replay or satisfy a partial inventory census", async () => {
  const source = rawFile([recorded, recorded]);

  const repeated = await Effect.runPromise(
    judgeSearchReleaseCorpus({ ...reference(candidate), corpus: source }),
  );

  expect(repeated).toMatchObject({ replayable: 2, unknown: 2, passed: 0 });

  const onePage = rawFile([
    {
      ...recorded,
      requestHitCount: "2",
      responseBody: JSON.stringify({ hits: [{ objectID: first }], nbHits: 2 }),
    },
  ]);

  const prefixOnly = await Effect.runPromise(
    judgeSearchReleaseCorpus({
      corpus: onePage,
      replay: rawFile({
        results: [
          {
            ...candidate,
            actual: 2,
            expected: 2,
            scanned: 2,
            firstHitMatches: null,
            responseCountMatches: true,
          },
        ],
      }),
    }),
  );

  expect(prefixOnly.rows[0]?.reason).toBe("missing-historical-eligibility");
});

test("contradictory replay and response precision fails on the captured request", async () => {
  const judged = await Effect.runPromise(
    judgeSearchReleaseCorpus({
      ...reference(candidate),
      corpus: rawFile([{ ...recorded, requestExhaustiveNbHits: false }]),
    }),
  );

  expect(judged).toMatchObject({ failed: 1, passed: 0, unknown: 0 });
});

test("reconciled turnover on a partial page leaves the new roster digest unknown", async () => {
  const corpus = rawFile([
    {
      ...recorded,
      requestHitCount: "2",
      responseBody: JSON.stringify({ hits: [{ vin: first, objectID: first }], nbHits: 2 }),
    },
  ]);

  const replay = rawFile({
    results: [{ ...candidate, expected: 2, actual: 2, scanned: 2, responseCountMatches: true }],
  });

  const receipt = rawFile({
    ...identity,
    countPrecision: "exact",
    historical: 2,
    recordedCount: 2,
    indexed: 2,
    shared: 1,
    departed: 1,
    laterArrivals: 1,
    otherAdditions: 0,
    retainedOutsideResult: 0,
    scan: { n: 2, missing: 0, unexpected: 0 },
    missingRecordedIds: 0,
    recordedIds: 1,
  });

  const rosters = [{ roster: rawFile({ ...identity, vins: [other, first] }), receipt }];
  const result = await Effect.runPromise(judgeSearchReleaseCorpus({ corpus, replay, rosters }));
  expect(result.rows[0]).toMatchObject({
    state: "passed",
    response: { nbHits: 2, orderedVins: [first], eligibleSha256: null },
  });
});
