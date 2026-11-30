import { expect, test } from "bun:test";
import { Schema } from "effect";
import { ArchivedLog } from "./shadow-log-page.ts";
import { ShadowExport, corroborate } from "./shadow-log-window.ts";

const start = Date.parse("2026-11-20T10:00:00Z"),
  hour = 3_600_000,
  end = start + 48 * hour;

const id = "1FTPW14596K123456";
const req = { indexName: "vehicles", query: "audi sq5", hitsPerPage: 24, page: 0 };
const limits = { batch: 1, capacity: 0, clock: 0, invalid: 0, oversized: 0 };

const fixture = () => ({
  window: Schema.decodeUnknownSync(ShadowExport)({
    version: 1,
    start,
    end,
    summary: {},
    hours: Array.from({ length: 48 }, (_, i) => {
      const sentAt = start + i * hour + 30_000;

      const grant = {
        credential: "secured",
        tier: "free",
        hiddenSources: ["pyp"],
        visibleLimit: "unknown",
      };

      const pages = [
        {
          ordinal: 0,
          request: req,
          effectivePage: 0,
          effectiveHitsPerPage: 24,
          total: 1,
          countPrecision: "exact",
          orderedVins: [id],
          mounted: { visibleLimit: 24, positions: [0] },
        },
      ];

      const submission = {
        version: 1,
        kind: "paired",
        sentAt,
        grant,
        batchSize: 2,
        auxiliary: 1,
        outsidePanel: 0,
        unknownGrant: 0,
        oversized: 0,
        invalidPages: 0,
        pages,
      };

      return {
        limits,
        coverage: {},
        records: [{ provenance: "browser-reported", receivedAt: sentAt + 1100, submission }],
      };
    }),
  }),
  logs: Array.from({ length: 50 }, (_, i) =>
    Schema.decodeUnknownSync(ArchivedLog)({
      timestamp: new Date(start + (i - 1) * hour + 30_000).toISOString(),
      signature: "synthetic-" + i,
      method: "POST",
      status: "200",
      pathname: "/1/indexes/*/queries",
      observedSubqueryCount: 2,
      requestBody: JSON.stringify({
        requests: [
          { ...req, filters: 'NOT source:"pyp"' },
          { indexName: "vehicles", hitsPerPage: 0 },
        ],
      }),
      responseBody: JSON.stringify({
        results: [
          {
            page: 0,
            hitsPerPage: 24,
            nbHits: 1,
            exhaustive: { nbHits: true },
            hits: [{ vin: id, objectID: id }],
          },
          { nbHits: 321, hits: [] },
        ],
      }),
    }),
  ),
});

test("corroborates distinct physical batches in two observed days without authenticating a browser grant", () => {
  const { window, logs } = fixture();
  expect(corroborate(window, logs).summary).toMatchObject({
    completeBatches: 48,
    completeNonemptyPages: 48,
    daysWithNonemptyCorroboration: 2,
    recordedBackendEvidenceSufficient: true,
    grantIdentity: "unverified",
    mountedVisibility: "unverified",
  });
});

test("shared physical log, plausible clipped rivals, missing hours and dropped collector packets fail closed", () => {
  const { window, logs } = fixture();

  const log = logs[1],
    bucket = window.hours[0];

  if (!log || !bucket) throw Error("Missing fixture.");
  const alias = { ...log, signature: "same-outcome" };

  const twice = {
    ...bucket,
    limits: { ...limits, batch: 2 },
    records: [...bucket.records, ...bucket.records],
  };

  const missed = {
    ...window,
    hours: [{ ...bucket, records: [], limits: { ...limits, batch: 0 } }, ...window.hours.slice(1)],
  };

  expect(corroborate(window, [...logs, alias]).summary).toMatchObject({
    ambiguousBatches: 1,
    completeBatches: 47,
    recordedBackendEvidenceSufficient: false,
  });
  expect(
    corroborate(window, [...logs, { ...alias, requestBody: "{", responseBody: "{" }]).summary
      .ambiguousBatches,
  ).toBe(1);
  expect(
    corroborate({ ...window, hours: [twice, ...window.hours.slice(1)] }, logs).summary
      .ambiguousBatches,
  ).toBe(2);
  expect(corroborate(missed, logs).summary).toMatchObject({
    unobservedPanelBatches: 1,
    hoursWithoutStoredPackets: [0],
    recordedBackendEvidenceSufficient: false,
  });
  expect(
    corroborate(
      missed,
      logs.filter((r) => r !== log),
    ).summary,
  ).toMatchObject({ hoursWithoutArchivedBatches: [0], recordedBackendEvidenceSufficient: false });
  expect(
    corroborate(
      {
        ...window,
        hours: [{ ...bucket, limits: { ...limits, capacity: 1 } }, ...window.hours.slice(1)],
      },
      logs,
    ).summary.recordedBackendEvidenceSufficient,
  ).toBe(false);
});

test("a retained first VIN, substituted page, omitted second hit query, or missing log boundaries cannot stand in for a complete comparison", () => {
  const { window, logs } = fixture();
  const row = logs[1];

  if (!row) throw Error("Missing fixture.");

  const replace = (delta: Partial<typeof row>) => [
    ...logs.slice(0, 1),
    { ...row, ...delta },
    ...logs.slice(2),
  ];

  expect(
    corroborate(window, replace({ responseBody: '{"results":[{"hits":[{"vin":"' + id + '",' }))
      .summary,
  ).toMatchObject({
    firstVinOnlyBatches: 1,
    completeBatches: 47,
    recordedBackendEvidenceSufficient: false,
  });
  expect(
    corroborate(
      window,
      replace({ responseBody: row.responseBody.replaceAll(id, "1FTPW14596K123457") }),
    ).summary.unmatchedBatches,
  ).toBe(1);
  expect(
    corroborate(
      window,
      replace({
        requestBody: JSON.stringify({ requests: [{ ...req, filters: 'NOT source:"pyp"' }, req] }),
      }),
    ).summary,
  ).toMatchObject({ omittedTrustedPages: 1, recordedBackendEvidenceSufficient: false });
  expect(corroborate(window, logs.slice(1, -1)).summary.archiveBracketsWindow).toBe(false);
});
