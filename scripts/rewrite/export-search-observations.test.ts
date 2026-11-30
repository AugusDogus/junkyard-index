import { expect, test } from "bun:test";
import { summarizeObservedHour } from "./export-search-observations";
test("unverified, omitted, oversized and refused packets never count as compared pages", () => {
  const stored = {
    provenance: "browser-reported",
    receivedAt: 1,
    submission: {
      version: 1,
      kind: "paired",
      sentAt: 1,
      batchSize: 5,
      grant: null,
      auxiliary: 1,
      outsidePanel: 1,
      invalidPages: 1,
      unknownGrant: 1,
      oversized: 1,
      pages: [],
    },
  };
  const packet = {
    ...stored,
    submission: { version: 1, kind: "oversized-batch", sentAt: 1 },
  };
  const out = summarizeObservedHour([
    [JSON.stringify(stored), packet],
    ["batch", "2", "capacity", 7, "clock", 2, "invalid", 5, "oversized", 1],
  ]);
  expect(out.limits).toEqual({
    batch: 2,
    capacity: 7,
    clock: 2,
    invalid: 5,
    oversized: 1,
  });
  expect(out.coverage).toMatchObject({
    completeBackendPages: 0,
    nonemptyBackendPages: 0,
    unknownGrant: 1,
    outsidePanel: 1,
    invalidPages: 1,
    oversizedPages: 1,
    oversizedBatches: 1,
    auxiliary: 1,
  });
  expect(() => summarizeObservedHour([[packet], ["batch", 0]])).toThrow(
    "accepted-batch counter",
  );
});
test("complete full or exact terminal pages and uncertain shorter pages have separate totals", () => {
  const known = {
    credential: "secured",
    tier: "free",
    hiddenSources: [],
    visibleLimit: "unknown",
  };
  const item = {
    effectiveHitsPerPage: 24,
    effectivePage: 0,
    countPrecision: "exact",
    total: 1,
    orderedVins: ["1FTPW14596K123456"],
    request: { indexName: "vehicles", query: "", hitsPerPage: 24 },
  };
  const submission = {
    version: 1,
    kind: "paired",
    sentAt: 1,
    batchSize: 3,
    grant: known,
    auxiliary: 0,
    outsidePanel: 0,
    invalidPages: 0,
    unknownGrant: 0,
    oversized: 0,
    pages: [
      { ...item, ordinal: 0, mounted: { visibleLimit: 24, positions: [0] } },
      {
        ...item,
        ordinal: 1,
        total: 300,
        mounted: { visibleLimit: null, positions: [0] },
      },
      { ...item, ordinal: 2, countPrecision: "estimated" },
    ],
  };
  const hour = summarizeObservedHour([
    [{ provenance: "browser-reported", receivedAt: 1, submission }],
    ["batch", 1],
  ]);
  for (const mounted of [
    { visibleLimit: 24, positions: [] },
    { visibleLimit: 24, positions: [1] },
    { visibleLimit: 24, positions: [0, 0] },
    { visibleLimit: 10, positions: [0] },
    { visibleLimit: 24, positions: [0], url: "/search?q=private" },
  ]) {
    expect(() =>
      summarizeObservedHour([
        [
          {
            provenance: "browser-reported",
            receivedAt: 1,
            submission: {
              ...submission,
              pages: [
                { ...item, ordinal: 0, mounted },
                ...submission.pages.slice(1),
              ],
            },
          },
        ],
        ["batch", 1],
      ]),
    ).toThrow();
  }
  expect(hour.coverage).toMatchObject({
    completeBackendPages: 1,
    nonemptyBackendPages: 1,
    unverifiedPageLengths: 2,
    fullyMountedPages: 1,
    partiallyMountedPages: 1,
    unobservedMounts: 1,
    mountedCards: 2,
  });
});
