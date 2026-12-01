import type { CrawlCapture } from "./crawl-traffic-summary.ts";
import { createHash } from "node:crypto";
import { Effect, Redacted } from "effect";
import { decodeReport } from "@junkyard-index/crawl-evidence";
import { chunkName, dayMs, deliveryHorizonMs } from "./bristol-day-evidence.ts";
import { projectBristolLedger, sha256 } from "./bristol-ledger-projection.ts";

export const fixtureKey = Redacted.make("synthetic-projection-key-for-isolated-tests");
export const fixtureBucket = "junkyard-index-rewrite-crawlreports-parallel-fixture";
export const fixtureDeployment = "dpl_fixture";
const rowsPerRun = [2, 3];

export const fixture = Effect.fnUntraced(function* (
  day: "2026-12-01" | "2026-11-30" | "2026-12-02" = "2026-12-01",
) {
  const start = Date.parse(day + "T00:00:00Z"),
    end = start + dayMs + deliveryHorizonMs;

  const runs = rowsPerRun.map((pages, i) => {
    const offset = start + i * 20000,
      runId = "private-run-" + i,
      workflow = "private-workflow-" + i,
      stepId = "private-chunk-" + i;

    const event = (eventType: string, t: number, chunk: boolean) => ({
      eventType,
      eventId: eventType,
      runId: workflow,
      createdAt: new Date(offset + t).toISOString(),
      correlationId: chunk ? stepId : null,
      stepName: chunk ? chunkName : null,
      deploymentId: fixtureDeployment,
    });

    return {
      run: {
        sourceRunId: runId + ":alshned",
        runId,
        workflow,
        startedAt: offset + 5,
        completedAt: offset + 12000,
        publishedAt: offset + 13000,
        status: "success",
        acceptance: "accepted",
        pages,
        vehicles: 1,
      },
      events: [
        event("run_created", 0, false),
        event("step_created", 100, true),
        event("step_started", 100, true),
        event("step_completed", 11000, true),
        event("run_completed", 12000, false),
      ],
    };
  });

  const reports = yield* Effect.forEach(rowsPerRun, (pages, i) =>
    Effect.gen(function* () {
      const base = start + i * 20000;

      const report = yield* decodeReport({
        id: "00000000-0000-4000-8000-00000000000" + i,
        stack: "vercel",
        source: "alshned",
        rows: Array.from({ length: pages }, (_, j) => ({
          utcDay: start / dayMs,
          host: "alshnedauto.com",
          yard: "bristol",
          transport: "http",
          outcome: { kind: "response", status: 200, challenge: false },
          timing: [base + 2000 + j * 3000, base + 2100 + j * 3000],
          count: 1,
        })),
      });

      const body = JSON.stringify(report);

      return {
        report,
        etag: '"' + createHash("md5").update(body).digest("hex") + '"',
        uploadedAt: new Date(base + 10000).toISOString(),
      };
    }),
  );

  const capture = {
    stack: "vercel",
    from: new Date(start).toISOString(),
    until: new Date(end).toISOString(),
    reports,
  } as const;

  const evidence = {
    day,
    capturedAt: end,
    logUntil: end,
    runs,
    failedReportIds: reports.map((item) => item.report.id),
  };

  const retained =
    day === "2026-12-02"
      ? {
          deliveries: {
            reports: reports.map(({ report }, i) => ({
              owner: { runId: "private-run-" + i, stepId: "private-chunk-" + i, attempt: 1 },
              id: report.id,
              rows: report.rows.length,
              dispatches: report.rows.length,
            })),
            failedReportIds: evidence.failedReportIds,
          },
          archive: {
            day,
            objects: runs.length + reports.length,
            bytes: 432,
            manifestSha256: sha256("fixture retained manifest"),
            ciphertextSha256: sha256("fixture retained ciphertext"),
          },
        }
      : undefined;

  const ledger = yield* projectBristolLedger(
    evidence,
    new Set([fixtureDeployment]),
    fixtureKey,
    retained,
  );

  const archived = fixtureArchive(capture);

  return { evidence, capture, retained, ...archived, ...ledger };
});

export function fixtureArchive(input: typeof CrawlCapture.Type) {
  const reports = input.reports.map((item) => ({
    ...item,
    etag: '"' + createHash("md5").update(JSON.stringify(item.report)).digest("hex") + '"',
  }));

  const capture = { ...input, reports };
  const raw = JSON.stringify(capture);

  const entries = reports.map(({ report, uploadedAt, etag }) => [
    `v1/vercel/${report.source}/${report.id}.json`,
    uploadedAt,
    etag,
    Buffer.byteLength(JSON.stringify(report)),
  ]);

  const manifest = {
    version: 1,
    capturedAt: capture.until,
    bucket: fixtureBucket,
    prefix: "v1/vercel/",
    from: capture.from,
    until: capture.until,
    objects: reports.length,
    objectBytes: reports.reduce(
      (bytes, { report }) => bytes + Buffer.byteLength(JSON.stringify(report)),
      0,
    ),
    firstListPages: 1,
    secondListPages: 1,
    manifestSha256: sha256(JSON.stringify(entries)),
    rawSha256: sha256(raw),
    readPermission: "object-read-only",
    matchedManifests: 2,
  };

  return { raw, manifest };
}
