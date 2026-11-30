import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { WINDOW_START, logInterval } from "./hourly-shadow-inputs.ts";
import { HourlyReport } from "./hourly-shadow-verdict.ts";
import { finalizeShadow } from "./hourly-shadow-run.ts";
import { ArchivedLog } from "./shadow-log-page.ts";
import { ShadowExport, corroborate } from "./shadow-log-window.ts";

const start = Date.parse("2026-11-20T10:00:00Z"),
  hour = 3_600_000;

const id = "1FTPW14596K123456";
const req = { indexName: "vehicles", query: "audi sq5", hitsPerPage: 24, page: 0 };
const limits = { batch: 1, capacity: 0, clock: 0, invalid: 0, oversized: 0 };

const fixture = (windowStart = start) => ({
  window: Schema.decodeUnknownSync(ShadowExport)({
    version: 1,
    start: windowStart,
    end: windowStart + 48 * hour,
    summary: {},
    hours: Array.from({ length: 48 }, (_, i) => {
      const sentAt = windowStart + i * hour + 30_000;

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
      timestamp: new Date(windowStart + (i - 1) * hour + 30_000).toISOString(),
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

test("48 archived hours finalize offline, preserve overlap and reject an altered receipt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "jyi-shadow-window-"));
  const { window, logs } = fixture(WINDOW_START);

  const checkpoint = {
    sourceSamples: IngestionSource.literals.map((source) => ({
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
  };

  const write = async (index: number, kind: string, contents: string) => {
    const path = join(directory, String(index).padStart(2, "0") + "-" + kind + ".json");
    await writeFile(path, contents, { mode: 0o600 });

    return createHash("sha256").update(contents).digest("hex");
  };

  try {
    for (const [index, bucket] of window.hours.entries()) {
      const { from, to } = logInterval(index);
      const captured = WINDOW_START + (index + 1) * hour + 720_000;
      const capturedAt = new Date(captured).toISOString();
      const archived = logs.slice(index, index + 3);
      const redis = await write(index, "redis", JSON.stringify({ capturedAt, bucket }));

      const source = await write(
        index,
        "source",
        JSON.stringify({ ...checkpoint, capturedAt: captured }),
      );

      const logged = await write(
        index,
        "logs",
        JSON.stringify({
          from: new Date(from).toISOString(),
          to: new Date(to).toISOString(),
          capturedAt,
          physicalPages: 1,
          archivedRows: 3,
          lowerBracket: archived[0]?.timestamp ?? null,
          upperBracket: null,
          pageLimitReached: false,
          logs: archived,
        }),
      );

      await write(
        index,
        "report",
        JSON.stringify({
          capturedAt,
          index,
          provisional: true,
          bucketSha256: redis,
          logsSha256: logged,
          checkpointSha256: source,
          candidate: {
            status: "candidate-checkpoint-stable",
            comparisons: [
              {
                record: 0,
                ordinal: 0,
                logRow: 1,
                observedCount: 1,
                candidateCount: 1,
                observedPrecision: "exact",
                orderedPageMatches: true,
                currentEligibilityAgrees: true,
              },
            ],
          },
        }),
      );
    }

    await Effect.runPromise(finalizeShadow(directory));
    await Effect.runPromise(finalizeShadow(directory));
    const verdict = await Bun.file(join(directory, "final.json")).json();
    expect(verdict).toMatchObject({
      summary: {
        completePages: 48,
        archivePhysicalBatches: 48,
        recordedBackendEvidenceSufficient: true,
      },
      candidate: { matchedPages: 48, stableReplays: 48, differingOrderedPages: 0 },
      gatedDays: 0,
    });

    const report = Schema.decodeUnknownSync(Schema.fromJsonString(HourlyReport))(
      await Bun.file(join(directory, "00-report.json")).text(),
    );

    await write(
      0,
      "report",
      JSON.stringify({
        ...report,
        candidate: {
          ...report.candidate,
          comparisons: report.candidate.comparisons.map((c) => ({
            ...c,
            orderedPageMatches: false,
          })),
        },
      }),
    );
    await rm(join(directory, "final.json"));
    expect(await Effect.runPromise(Effect.result(finalizeShadow(directory)))).toHaveProperty(
      "_tag",
      "Failure",
    );
    expect(await Bun.file(join(directory, "final.json")).json()).toMatchObject({
      candidate: { differingOrderedPages: 1 },
    });

    await writeFile(
      join(directory, "00-source.json"),
      JSON.stringify({ ...checkpoint, capturedAt: WINDOW_START + hour }),
    );
    expect(await Effect.runPromise(Effect.result(finalizeShadow(directory)))).toHaveProperty(
      "_tag",
      "Failure",
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
