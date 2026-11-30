import { expect, test } from "bun:test";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { classifyShadowCheckpoint } from "./hourly-shadow-checkpoint.ts";
import { EXPIRES, HOUR_MS, logInterval, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { evaluateBuyer, validateBuyer } from "./boat-window-buyer.ts";

const vin = "1FTPW14596K123456";
const request = { indexName: "vehicles", hitsPerPage: 24, query: "audi", page: 0 };
const iso = (t: number) => new Date(t).toISOString();

function hour(index: number) {
  const { from, to } = logInterval(index);
  const start = WINDOW_START + index * HOUR_MS;
  const sentAt = start + HOUR_MS / 2;
  const capturedAt = start + HOUR_MS + 720_000;

  const bracket = {
    method: "OTHER",
    pathname: "/other",
    status: "other",
    signature: "a".repeat(64),
    requestBody: "",
    responseBody: "",
  };

  const log = {
    timestamp: iso(sentAt),
    method: "POST",
    pathname: "/1/indexes/*/queries",
    status: "200",
    signature: "b".repeat(64),
    requestBody: JSON.stringify({ requests: [request] }),
    responseBody: JSON.stringify({
      results: [
        { page: 0, hitsPerPage: 24, nbHits: 1, hits: [{ objectID: vin }], exhaustiveNbHits: true },
      ],
    }),
  };

  const page = {
    ordinal: 0,
    request,
    effectivePage: 0,
    effectiveHitsPerPage: 24,
    total: 1,
    countPrecision: "exact",
    orderedVins: [vin],
    mounted: { visibleLimit: 24, positions: [0] },
  };

  const submission = {
    version: 1,
    kind: "paired",
    sentAt,
    grant: { credential: "secured", tier: "free", hiddenSources: [], visibleLimit: "unknown" },
    batchSize: 1,
    auxiliary: 0,
    outsidePanel: 0,
    unknownGrant: 0,
    oversized: 0,
    invalidPages: 0,
    pages: [page],
  };

  const lowerBracket = iso(from - 1);
  const upperBracket = iso(to);

  const bucket = {
    coverage: { sourcePresence: "recorded" },
    limits: { batch: 1, clock: 0, capacity: 0, invalid: 0, oversized: 0 },
    records: [{ receivedAt: sentAt, provenance: "browser-reported", submission }],
  };

  return {
    version: 1,
    windowStart: WINDOW_START,
    index,
    redis: { capturedAt: iso(capturedAt), bucket },
    logs: {
      from: iso(from),
      to: iso(to),
      capturedAt: iso(capturedAt),
      lowerBracket,
      upperBracket,
      physicalPages: 1,
      archivedRows: 3,
      pageLimitReached: false,
      logs: [log, { ...bracket, timestamp: lowerBracket }, { ...bracket, timestamp: upperBracket }],
    },
    source: classifyShadowCheckpoint({
      capturedAt,
      sourceSamples: IngestionSource.literals.map((source) => ({
        source,
        examined: 1,
        publishedAt: sentAt,
        ownerHidden: 0,
      })),
      latestPublication: null,
      latestSearchReleaseAt: null,
      indexVersion: null,
      liveGeneration: null,
      inFlightGeneration: null,
      projector: null,
      retainedOutboxTip: null,
    }),
  };
}

function fullWindow() {
  return Array.from({ length: 48 }, (_, index) => validateBuyer(hour(index), index));
}

test("corroborates 48 independent buyer hours without earning a candidate gate", () => {
  expect(evaluateBuyer(fullWindow().reverse())).toMatchObject({
    hours: 48,
    completePages: 48,
    completeNonemptyPages: 48,
    daysWithNonemptyCorroboration: 2,
    archiveGapHours: [],
    absentSourceHours: [],
    recordedBackendEvidenceSufficient: 1,
    candidate: { status: "unknown", missingCandidateEvidence: 48, stableReplays: 0 },
    gatedDays: 0,
  });
});

test("rejects duplicate and missing hours", () => {
  const hours = fullWindow();
  const first = hours[0];

  if (!first) throw Error("Missing fixture.");

  expect(() => evaluateBuyer(hours.slice(1))).toThrow("48 hours");
  expect(() => evaluateBuyer([first, ...hours.slice(0, 47)])).toThrow("48 hours");
});

test("rejects data outside the projection without including the input in an error", () => {
  const h = hour(0);
  const log = h.logs.logs[0];

  if (!log) throw Error("Missing fixture.");
  const secret = "fixture-private-marker";

  for (const row of [
    { ...log, signature: secret },
    { ...log, pathname: "/1/indexes/*/queries?" + secret },
    { ...log, requestBody: log.requestBody.replace("audi", secret) },
    {
      ...log,
      requestBody: log.requestBody.replace('"query":', '"query":"' + secret + '","query":'),
    },
    {
      ...log,
      responseBody: log.responseBody.replace('"page":', '"discard":"' + secret + '","page":'),
    },
  ]) {
    const candidate = { ...h, logs: { ...h.logs, logs: [row, ...h.logs.logs.slice(1)] } };
    expect(() => validateBuyer(candidate, 0)).toThrow("invalid projected archive evidence");
  }

  const withSecret = { ...h.redis.bucket, coverage: { sourcePresence: "recorded", extra: secret } };
  expect(() => validateBuyer({ ...h, redis: { ...h.redis, bucket: withSecret } }, 0)).toThrow(
    "invalid collector evidence",
  );
  expect(() => validateBuyer({ ...h, token: secret }, 0)).toThrow("invalid envelope");
});

test("validates source timestamps, receiver slots, archive brackets and checkpoint consistency", () => {
  const h = hour(0);
  const { bucket } = h.redis;
  const record = bucket.records[0];

  if (!record) throw Error("Missing fixture.");

  expect(() => validateBuyer(h, 1)).toThrow("invalid envelope");
  expect(() =>
    validateBuyer({ ...h, redis: { ...h.redis, capturedAt: iso(h.source.capturedAt - 1) } }, 0),
  ).toThrow("eligible interval");
  expect(() => validateBuyer({ ...h, source: { ...h.source, capturedAt: EXPIRES } }, 0)).toThrow(
    "eligible interval",
  );
  expect(() =>
    validateBuyer(
      {
        ...h,
        redis: {
          ...h.redis,
          bucket: { ...bucket, records: [{ ...record, receivedAt: WINDOW_START + HOUR_MS }] },
        },
      },
      0,
    ),
  ).toThrow("invalid collector evidence");
  expect(() => validateBuyer({ ...h, logs: { ...h.logs, lowerBracket: h.logs.from } }, 0)).toThrow(
    "invalid projected archive",
  );
  expect(() => validateBuyer({ ...h, logs: { ...h.logs, pageLimitReached: true } }, 0)).toThrow(
    "invalid projected archive",
  );
  expect(() =>
    validateBuyer({ ...h, source: { ...h.source, projection: "retained-changes-ahead" } }, 0),
  ).toThrow("contradictory source checkpoint");
});

test("a retained empty bucket or an unbracketed archive cannot establish a covered window", () => {
  const h = hour(0);
  const { bucket } = h.redis;

  const empty = {
    ...bucket,
    coverage: { sourcePresence: "no-retained-records-or-counters" },
    records: [],
    limits: { ...bucket.limits, batch: 0 },
  };

  const logs = { ...h.logs, upperBracket: null, logs: h.logs.logs.slice(0, 2), archivedRows: 2 };

  const missing = validateBuyer({ ...h, redis: { ...h.redis, bucket: empty }, logs }, 0);
  const result = evaluateBuyer([missing, ...fullWindow().slice(1)]);

  expect(result).toMatchObject({
    absentSourceHours: [0],
    archiveGapHours: [0],
    recordedBackendEvidenceSufficient: 0,
    gatedDays: 0,
  });

  expect(() =>
    validateBuyer(
      { ...h, redis: { ...h.redis, bucket: { ...bucket, coverage: empty.coverage } } },
      0,
    ),
  ).toThrow("invalid collector evidence");
});

test("accepts a stored zero-hit page size and preserves the positive request size requirement", () => {
  const h = hour(0);
  const { bucket } = h.redis;
  const record = bucket.records[0];
  const page = record?.submission.pages[0];

  if (!record || !page) throw Error("Missing fixture.");
  const { mounted: _mounted, ...unmounted } = page;
  const emptyPage = { ...unmounted, effectiveHitsPerPage: 0, orderedVins: [] };

  function withPage(value: typeof emptyPage) {
    const records = [{ ...record, submission: { ...record?.submission, pages: [value] } }];

    return { ...h, redis: { ...h.redis, bucket: { ...bucket, records } } };
  }

  expect(validateBuyer(withPage(emptyPage), 0).redis.bucket.records).toHaveLength(1);
  expect(() =>
    validateBuyer(withPage({ ...emptyPage, request: { ...page.request, hitsPerPage: 0 } }), 0),
  ).toThrow("invalid envelope");
});

test("retains the safe clipped VIN fragment and rejects extra raw response bytes", () => {
  const h = hour(0);
  const log = h.logs.logs[0];

  if (!log) throw Error("Missing fixture.");
  const safe = '{"results":[{"hits":[{"vin":"' + vin + '",';

  const withBody = (responseBody: string) => ({
    ...h,
    logs: { ...h.logs, logs: [{ ...log, responseBody }, ...h.logs.logs.slice(1)] },
  });

  expect(validateBuyer(withBody(safe), 0).logs.logs[0]?.responseBody).toBe(safe);
  expect(() => validateBuyer(withBody(safe + '"private":"private-test-marker"'), 0)).toThrow(
    "invalid projected archive",
  );
});

test("checks the browser clock skew at the inclusive ten-minute limit", () => {
  const h = hour(0);
  const { bucket } = h.redis;
  const record = bucket.records[0];

  if (!record) throw Error("Missing fixture.");
  const { submission } = record;

  const shifted = (offset: number) => ({
    ...h,
    redis: {
      ...h.redis,
      bucket: {
        ...bucket,
        records: [{ ...record, submission: { ...submission, sentAt: record.receivedAt + offset } }],
      },
    },
  });

  for (const offset of [-600_000, 600_000])
    expect(validateBuyer(shifted(offset), 0).redis.bucket.records).toHaveLength(1);

  for (const offset of [-600_001, 600_001])
    expect(() => validateBuyer(shifted(offset), 0)).toThrow("invalid collector evidence");
});
