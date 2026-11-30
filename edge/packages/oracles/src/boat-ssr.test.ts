import { expect, test } from "bun:test";
import { evaluateSsr, validateSsr } from "./boat-ssr.ts";

const start = 1_796_083_200_000;
const interval = 3_600_000;

function hour(index: number) {
  return { version: 1, windowStart: start, index, from: start + index * interval, capacity: 0 };
}

const grant = {
  credential: "unrestricted-server",
  tier: "full",
  hiddenSources: [],
  visibleLimit: "unknown",
} as const;

const page = {
  ordinal: 0,
  request: { indexName: "vehicles", hitsPerPage: 24 },
  effectivePage: 0,
  effectiveHitsPerPage: 24,
  total: 1,
  countPrecision: "exact",
  orderedVins: ["1HGCM82633A004352"],
} as const;

const paired = {
  version: 1,
  kind: "paired",
  sentAt: start,
  grant,
  batchSize: 1,
  auxiliary: 0,
  outsidePanel: 0,
  invalidPages: 0,
  unknownGrant: 0,
  oversized: 0,
  pages: [page],
} as const;

const receipt = {
  version: 1,
  path: "signed-in-ssr",
  sentAt: start,
  receivedAt: start + 1,
  batch: paired,
} as const;

function emptyWindow() {
  return Array.from({ length: 48 }, (_, i) => validateSsr({ ...hour(i), records: [] }, i));
}

test("keeps the SSR archive and counts observed pages without awarding days", () => {
  const hours = emptyWindow();
  const first = { ...hour(0), capacity: 2, records: [receipt] };
  hours[0] = validateSsr(first, 0);
  const result = evaluateSsr(hours);
  expect(result.archive).toEqual({
    version: 1,
    start,
    end: start + 48 * interval,
    hours: hours.map(({ from, capacity, records }) => ({ from, capacity, records })),
  });
  expect(result.archive.hours[0]?.records).toEqual([receipt]);
  expect(result.receipts).toBe(1);
  expect(result.pairedPages).toBe(1);
  expect(result.capacity).toBe(2);
  expect(result.status).toBe("paired-SSR-pages-observed");
  expect(result.gateDays).toBe(0);
});

test("distinguishes a complete zero-page archive from incomplete or misindexed evidence", () => {
  const hours = emptyWindow();
  expect(evaluateSsr(hours).status).toBe("no-paired-SSR-pages-observed");
  expect(() => evaluateSsr(hours.slice(1))).toThrow("all 48");
  expect(() => evaluateSsr(hours.toReversed())).toThrow("in order");
  expect(() => validateSsr({ ...hour(1), records: [] }, 0)).toThrow("Invalid SSR");
  expect(() => validateSsr({ ...hour(1), from: start, records: [] }, 1)).toThrow("Invalid SSR");
  const unpaired = { ...receipt, batch: { version: 1, kind: "unpaired", sentAt: start } };
  hours[0] = validateSsr({ ...hour(0), records: [unpaired] }, 0);
  const result = evaluateSsr(hours);
  expect(result.receipts).toBe(1);
  expect(result.pairedPages).toBe(0);
  expect(result.status).toBe("no-paired-SSR-pages-observed");
  expect(result.gateDays).toBe(0);
});

test("rejects unreviewed fields and invalid batches with a fixed error", () => {
  const request = { ...page.request, userToken: "private-test-marker" };

  const invalid = [
    { ...paired, pages: [{ ...page, request }] },
    { ...paired, pages: [{ ...page, mounted: { visibleLimit: null, positions: [] } }] },
    { ...paired, grant: { ...grant, hiddenSources: ["pyp", "pyp"] } },
    { ...paired, grant: { ...grant, credential: "secured" } },
    { ...paired, pages: [{ ...page, effectiveHitsPerPage: 0 }] },
    { ...paired, pages: [{ ...page, ordinal: 1 }] },
    { ...paired, batchSize: 2, pages: [page, page] },
    { ...paired, batchSize: 2 },
  ];

  for (const batch of invalid) {
    expect(() => validateSsr({ ...hour(0), records: [{ ...receipt, batch }] }, 0)).toThrow(
      /^Invalid SSR evidence for the requested hour\.$/u,
    );
  }

  const zeroSize = { ...page, effectiveHitsPerPage: 0, orderedVins: [] };
  const record = { ...receipt, batch: { ...paired, pages: [zeroSize] } };
  expect(validateSsr({ ...hour(0), records: [record] }, 0).records).toEqual([record]);
});

test("enforces receipt timestamps and byte and record budgets", () => {
  const invalid = [
    { ...receipt, batch: { ...paired, sentAt: start - 1 } },
    { ...receipt, receivedAt: start - 1 },
    { ...receipt, receivedAt: start + 48 * interval },
    { ...receipt, sentAt: start - 1, batch: { ...paired, sentAt: start - 1 } },
    {
      ...receipt,
      batch: {
        ...paired,
        pages: [
          {
            ...page,
            request: {
              ...page.request,
              attributesToRetrieve: Array.from({ length: 2500 }, () => "vin"),
            },
          },
        ],
      },
    },
  ];

  for (const record of invalid) {
    expect(() => validateSsr({ ...hour(0), records: [record] }, 0)).toThrow("Invalid SSR");
  }

  const records = Array.from({ length: 64 }, () => receipt);
  expect(validateSsr({ ...hour(0), records }, 0).records).toHaveLength(64);
  expect(() => validateSsr({ ...hour(0), records: [...records, receipt] }, 0)).toThrow(
    "Invalid SSR",
  );
  const lateReceipt = { ...receipt, receivedAt: start + interval };
  expect(validateSsr({ ...hour(0), records: [lateReceipt] }, 0).records).toEqual([lateReceipt]);
});

test("rejects unsafe hourly and aggregate capacity counts", () => {
  const hours = emptyWindow();
  const capacity = Number.MAX_SAFE_INTEGER;
  expect(() => validateSsr({ ...hour(0), capacity: capacity + 1, records: [] }, 0)).toThrow(
    "Invalid SSR",
  );
  hours[0] = validateSsr({ ...hour(0), capacity, records: [] }, 0);
  hours[1] = validateSsr({ ...hour(1), capacity: 1, records: [] }, 1);
  expect(() => evaluateSsr(hours)).toThrow("safe integer range");
});
