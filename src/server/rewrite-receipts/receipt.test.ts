import { expect, test } from "bun:test";
import { INGESTION_SOURCES } from "~/lib/ingestion-source";
import {
  acceptsWrite,
  AUDIT_END,
  byteLimit,
  filename,
  HOUR,
  PREFIX,
  receiptAt,
  validateReceipt,
  WINDOW_END,
  WINDOW_START,
  WRITE_END,
} from "./receipt";
import { LogSlice } from "./logs";

const from = WINDOW_START;
const closed = from + HOUR;
const ready = closed + 720000;
const logs = {
  from: new Date(from - 601000).toISOString(),
  to: new Date(closed + 601000).toISOString(),
  capturedAt: new Date(ready).toISOString(),
  physicalPages: 1,
  archivedRows: 1,
  lowerBracket: null,
  upperBracket: null,
  pageLimitReached: false,
  logs: [],
};
const buyer = {
  version: 1,
  windowStart: from,
  index: 0,
  redis: {
    capturedAt: new Date(ready).toISOString(),
    bucket: {
      records: [],
      limits: { batch: 0, clock: 0, capacity: 0, invalid: 0, oversized: 0 },
      coverage: { sourcePresence: "no-retained-records-or-counters" },
    },
  },
  logs,
  source: {
    capturedAt: ready,
    sourceSamples: INGESTION_SOURCES.map((source) => ({
      source,
      examined: 0,
      publishedAt: null,
      ownerHidden: 0,
    })),
    latestPublication: null,
    latestSearchReleaseAt: null,
    indexVersion: null,
    liveGeneration: null,
    inFlightGeneration: null,
    projector: null,
    retainedOutboxTip: null,
    visibility: { status: "observed", hiddenSources: [] },
    projection: "missing-checkpoint",
    historicalRequestGeneration: "unknown",
  },
};

test("admits the fixed receipt set and its timed write windows", () => {
  const names = new Set<string>();
  for (const kind of ["buyer", "ssr"] as const)
    for (let index = 0; index < 48; index++) {
      const r = { kind, index };
      const key = filename(r);
      names.add(key);
      expect(receiptAt(PREFIX + key)).toEqual(r);
    }
  expect(names.size).toBe(96);
  for (const invalid of [
    "../other",
    "buyer/0.json",
    "buyer/48.json",
    "buyer/%30%30.json",
    "candidate/00.json",
    "ssr/00.json?x=1",
    "smoke.json/",
  ])
    expect(receiptAt(PREFIX + invalid)).toBeNull();
  const first = { kind: "buyer", index: 0 } as const;
  expect(acceptsWrite(first, ready - 1)).toBe(false);
  expect(acceptsWrite(first, ready)).toBe(true);
  expect(acceptsWrite(first, WRITE_END)).toBe(false);
  expect(acceptsWrite({ kind: "ssr", index: 0 }, WINDOW_END - 1)).toBe(false);
  expect(acceptsWrite({ kind: "smoke" }, ready)).toBe(false);
  expect(byteLimit(first)).toBe(3145728);
  expect(AUDIT_END).toBeGreaterThan(WRITE_END);
});

test("requires source, capture clocks, counts and the declared hour to agree", () => {
  const receipt = { kind: "buyer", index: 0 } as const;
  const sample = (value: unknown) =>
    validateReceipt(receipt, JSON.stringify(value), ready);
  expect(sample(buyer)).toEqual({ kind: "hour" });
  for (const invalid of [
    { ...buyer, index: 1 },
    {
      ...buyer,
      source: {
        ...buyer.source,
        sourceSamples: buyer.source.sourceSamples.slice(1),
      },
    },
    { ...buyer, logs: { ...logs, to: new Date(closed).toISOString() } },
    {
      ...buyer,
      redis: {
        ...buyer.redis,
        bucket: { ...buyer.redis.bucket, unknown: "secret" },
      },
    },
    { ...buyer, source: { ...buyer.source, capturedAt: ready + 1 } },
  ])
    expect(sample(invalid)).toBeNull();
  expect(
    validateReceipt(
      receipt,
      '{"unknown":"private",' + JSON.stringify(buyer).slice(1),
      ready,
    ),
  ).toBeNull();
  expect(
    validateReceipt(
      receipt,
      '{"index":44,' + JSON.stringify(buyer).slice(1),
      ready,
    ),
  ).toBeNull();
});

test("only reviewed log bodies, omission markers and the clipped public VIN can be retained", () => {
  const row = {
    timestamp: logs.capturedAt,
    signature: "a".repeat(64),
    method: "POST",
    pathname: "/1/indexes/*/queries",
    status: "200",
    requestBody: '{"requests":[{"indexName":"omitted"}]}',
    responseBody: '{"results":[{"hits":[{"vin":"1HGCM82633A004352",',
  };
  const ok = (r: typeof row) =>
    LogSlice.safeParse({ ...logs, logs: [r] }).success;
  expect(ok(row)).toBe(true);
  expect(
    ok({
      ...row,
      requestBody: JSON.stringify({
        requests: [
          {
            indexName: "vehicles",
            hitsPerPage: 20,
            query: "audi",
            filters: 'NOT source:"pyp"',
          },
        ],
      }),
    }),
  ).toBe(true);
  for (const req of [
    { requests: [{ indexName: "omitted", ip: "1.2.3.4" }] },
    {
      requests: [
        { indexName: "vehicles", hitsPerPage: 20, query: "email@buyer.net" },
      ],
    },
    {
      requests: [
        {
          indexName: "vehicles",
          hitsPerPage: 20,
          filters: 'NOT source:"private"',
        },
      ],
    },
  ])
    expect(ok({ ...row, requestBody: JSON.stringify(req) })).toBe(false);
  expect(
    ok({
      ...row,
      responseBody: JSON.stringify({
        results: [
          {
            hits: [{ objectID: "1HGCM82633A004352", owner: "private" }],
            page: 0,
            hitsPerPage: 1,
            nbHits: 1,
          },
        ],
      }),
    }),
  ).toBe(false);
  expect(ok({ ...row, responseBody: row.responseBody + "secret" })).toBe(false);
});

test("SSR and final receipts cannot carry arbitrary records or bind a different slot", () => {
  const r = { kind: "ssr", index: 0 } as const;
  const ssr = {
    version: 1,
    windowStart: from,
    index: 0,
    from,
    capacity: 0,
    records: [],
  };
  expect(validateReceipt(r, JSON.stringify(ssr), WINDOW_END)).toEqual({
    kind: "hour",
  });
  expect(
    validateReceipt(r, JSON.stringify({ ...ssr, from: closed }), WINDOW_END),
  ).toBeNull();
  expect(
    validateReceipt(
      r,
      JSON.stringify({ ...ssr, records: [{ extra: "x" }] }),
      WINDOW_END,
    ),
  ).toBeNull();
  const f = {
    version: 1,
    windowStart: from,
    kind: "ssr",
    hours: 48,
    gateDays: 0,
    hourSha256: Array(48).fill("0".repeat(64)),
  };
  expect(
    validateReceipt(
      { kind: "final", series: "buyer" },
      JSON.stringify(f),
      WINDOW_END,
    ),
  ).toBeNull();
  expect(
    validateReceipt(
      { kind: "final", series: "ssr" },
      JSON.stringify(f),
      WINDOW_END,
    )?.kind,
  ).toBe("final");
});
