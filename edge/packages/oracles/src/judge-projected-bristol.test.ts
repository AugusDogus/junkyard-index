import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { Effect } from "effect";
import { closeBristolDay } from "./bristol-day-close.ts";
import type { BristolDayEvidence } from "./bristol-day-evidence.ts";
import { projectBristolLedger } from "./bristol-ledger-projection.ts";
import {
  fixture,
  fixtureArchive,
  fixtureBucket,
  fixtureDeployment,
  fixtureKey,
} from "./bristol-projection-fixtures.test-support.ts";
import { signBristolProjection } from "./bristol-projection-signature.ts";
import { projectBristolTraffic } from "./bristol-traffic-projection.ts";
import type { CrawlCapture } from "./crawl-traffic-summary.ts";
import { judgeProjectedBristol } from "./judge-projected-bristol.ts";

const vercel = generateKeyPairSync("ed25519"),
  r2 = generateKeyPairSync("ed25519");

type Day = typeof BristolDayEvidence.Type;

type Raw = typeof CrawlCapture.Type;

type Scenario = {
  label: string;
  evidence?: (d: Day) => Day;
  capture?: (c: Raw) => Raw;
  deploy?: string;
  reason?: string;
};

const scenarios: readonly Scenario[] = [
  { label: "closed independent day" },
  {
    label: "same daily total in the wrong runs",
    evidence: (d) => ({
      ...d,
      runs: d.runs.map((r, i) => ({ ...r, run: { ...r.run, pages: i === 0 ? 3 : 2 } })),
    }),
    reason: "checkpoint-pages-versus-physical-sends",
  },
  {
    label: "short log horizon",
    evidence: (d) => ({ ...d, logUntil: d.logUntil - 1 }),
    reason: "dispatch-day-or-late-upload-window",
  },
  {
    label: "short R2 window",
    capture: (c) => ({ ...c, until: new Date(Date.parse(c.until) - 1).toISOString() }),
    reason: "dispatch-day-or-late-upload-window",
  },
  {
    label: "unreconciled log delivery failure",
    evidence: (d) => ({ ...d, failedReportIds: [...d.failedReportIds, "private-missing"] }),
    reason: "unreconciled-delivery-failures",
  },
  {
    label: "open source run",
    evidence: (d) => ({
      ...d,
      runs: d.runs.map((r) => ({ ...r, run: { ...r.run, publishedAt: null } })),
    }),
    reason: "source-run-publication",
  },
  {
    label: "deployment pin mismatch",
    deploy: "dpl_unapproved",
    reason: "workflow-history-or-deployment",
  },
  {
    label: "missing workflow history",
    evidence: (d) => ({ ...d, runs: d.runs.map((r) => ({ ...r, events: [] })) }),
    reason: "missing-chunk-steps",
  },
  {
    label: "retried step",
    evidence: (d) => ({
      ...d,
      runs: d.runs.map((r) => ({
        ...r,
        events: r.events.flatMap((e) =>
          e.eventType === "step_started"
            ? [e, { ...e, eventId: "retry", eventType: "step_retried" }]
            : [e],
        ),
      })),
    }),
    reason: "chunk-retry-or-open-history",
  },
  {
    label: "receipt uploaded after its chunk",
    capture: (c) => ({ ...c, reports: c.reports.map((r) => ({ ...r, uploadedAt: c.until })) }),
    reason: "report-upload-outside-manifest",
  },
  {
    label: "no R2 reports",
    capture: (c) => ({ ...c, reports: [] }),
    reason: "missing-ordinary-traffic",
  },
  {
    label: "overlapping scopes",
    evidence: (d) => ({
      ...d,
      runs: d.runs.map((r) => ({
        ...r,
        events: r.events.map((e) =>
          e.eventType === "step_completed"
            ? { ...e, createdAt: new Date(d.capturedAt - 1000).toISOString() }
            : e,
        ),
      })),
    }),
    reason: "chunk-report-coverage",
  },
  {
    label: "open body",
    capture: (c) => ({
      ...c,
      reports: c.reports.map((r) => ({
        ...r,
        report: {
          ...r.report,
          rows: r.report.rows.map((row) => ({ ...row, timing: [row.timing?.[0] ?? 0, null] })),
        },
      })),
    }),
    reason: "send-or-completion-outside-chunk",
  },
  {
    label: "challenged response",
    capture: (c) => ({
      ...c,
      reports: c.reports.map((r) => ({
        ...r,
        report: {
          ...r.report,
          rows: r.report.rows.map((row) => ({
            ...row,
            outcome: { kind: "response", status: 200, challenge: true },
          })),
        },
      })),
    }),
    reason: "physical-attempt-attribution",
  },
  {
    label: "legacy shared-host emitter",
    capture: (c) => ({
      ...c,
      reports: c.reports.map((r) => ({
        ...r,
        report: {
          ...r.report,
          source: "other",
          rows: r.report.rows.map(({ timing: _timing, ...row }) => row),
        },
      })),
    }),
    reason: "shared-host-contributor",
  },
  {
    label: "new ordinary host",
    capture: (c) => ({
      ...c,
      reports: c.reports.map((r) => ({
        ...r,
        report: {
          ...r.report,
          rows: r.report.rows.map(({ timing: _timing, ...row }) => ({
            ...row,
            host: "other.example.com",
          })),
        },
      })),
    }),
    reason: "unexpected-bristol-host",
  },
];

for (const scenario of scenarios) {
  test("raw and signed projections agree for " + scenario.label, async () => {
    const data = await Effect.runPromise(fixture());

    const evidence = scenario.evidence?.(data.evidence) ?? data.evidence,
      capture = scenario.capture?.(data.capture) ?? data.capture;

    const deploy = new Set([scenario.deploy ?? fixtureDeployment]);
    const { raw, manifest } = fixtureArchive(capture);

    const [original, projected] = await Effect.runPromise(
      Effect.gen(function* () {
        const original = yield* closeBristolDay(evidence, capture, deploy);
        const { ledger, join } = yield* projectBristolLedger(evidence, deploy, fixtureKey);

        const traffic = yield* projectBristolTraffic(
          raw,
          JSON.stringify(manifest),
          fixtureBucket,
          JSON.stringify(join),
          fixtureKey,
        );

        const lw = yield* signBristolProjection(ledger, vercel.privateKey);
        const tw = yield* signBristolProjection(traffic, r2.privateKey);

        return [
          original,
          yield* judgeProjectedBristol("2026-12-01", lw, tw, vercel.publicKey, r2.publicKey),
        ] as const;
      }),
    );

    expect(original).toEqual(projected);

    if (scenario.reason) expect(projected.unresolved).toContain(scenario.reason);
    else expect(projected.limits?.yardCeiling).toBe(5);
  });
}

test("refuses cross-role, cross-slot, mismatched join, malformed and tampered source envelopes", async () => {
  const { raw, manifest, ledger, join } = await Effect.runPromise(fixture());

  const traffic = await Effect.runPromise(
    projectBristolTraffic(
      raw,
      JSON.stringify(manifest),
      fixtureBucket,
      JSON.stringify(join),
      fixtureKey,
    ),
  );

  const lw = await Effect.runPromise(signBristolProjection(ledger, vercel.privateKey));
  const tw = await Effect.runPromise(signBristolProjection(traffic, r2.privateKey));

  const wrongJoin = await Effect.runPromise(
    signBristolProjection({ ...traffic, joinDigest: "0".repeat(64) }, r2.privateKey),
  );

  const count = await Effect.runPromise(
    signBristolProjection({ ...ledger, chunks: 0 }, vercel.privateKey),
  );

  const scenarios = [
    judgeProjectedBristol("2026-11-30", lw, tw, vercel.publicKey, r2.publicKey),
    judgeProjectedBristol("2026-12-01", lw, tw, vercel.publicKey, vercel.publicKey),
    judgeProjectedBristol("2026-12-01", lw, tw, r2.publicKey, vercel.publicKey),
    judgeProjectedBristol("2026-12-01", tw, lw, vercel.publicKey, r2.publicKey),
    judgeProjectedBristol(
      "2026-12-01",
      lw.replace("ledger-v1", "ledger-v2"),
      tw,
      vercel.publicKey,
      r2.publicKey,
    ),
    judgeProjectedBristol("2026-12-01", lw, wrongJoin, vercel.publicKey, r2.publicKey),
    judgeProjectedBristol("2026-12-01", count, tw, vercel.publicKey, r2.publicKey),
    judgeProjectedBristol("2026-12-01", "{}", tw, vercel.publicKey, r2.publicKey),
  ];

  for (const scenario of scenarios)
    expect(await Effect.runPromise(Effect.isFailure(scenario))).toBe(true);
});

test("a complete historical rehearsal earns zero December gate credit", async () => {
  const { raw, manifest, ledger, join } = await Effect.runPromise(fixture("2026-11-30"));

  const traffic = await Effect.runPromise(
    projectBristolTraffic(
      raw,
      JSON.stringify(manifest),
      fixtureBucket,
      JSON.stringify(join),
      fixtureKey,
    ),
  );

  const lw = await Effect.runPromise(signBristolProjection(ledger, vercel.privateKey));
  const tw = await Effect.runPromise(signBristolProjection(traffic, r2.privateKey));

  const result = await Effect.runPromise(
    judgeProjectedBristol("2026-11-30", lw, tw, vercel.publicKey, r2.publicKey),
  );

  expect(result.unresolved).toEqual(["historical-rehearsal"]);
  expect(result.limits).toBeNull();
});

test("a forward limit requires two signed sources and the complete native terminal count", async () => {
  const valid = await Effect.runPromise(fixture("2026-12-02"));

  const traffic = await Effect.runPromise(
    projectBristolTraffic(
      valid.raw,
      JSON.stringify(valid.manifest),
      fixtureBucket,
      JSON.stringify(valid.join),
      fixtureKey,
    ),
  );

  const trafficWire = await Effect.runPromise(signBristolProjection(traffic, r2.privateKey));

  const inspect = async (ledger: typeof valid.ledger) =>
    Effect.runPromise(
      judgeProjectedBristol(
        "2026-12-02",
        await Effect.runPromise(signBristolProjection(ledger, vercel.privateKey)),
        trafficWire,
        vercel.publicKey,
        r2.publicKey,
      ),
    );

  const good = await inspect(valid.ledger);
  expect(good.unresolved).toEqual([]);
  expect(good.nativeDeliveryFailures).toBe(2);
  expect(good.limits?.hostCeiling).toBe(5);

  const archive = valid.ledger.archive;

  if (!archive) throw new Error("Forward fixture is missing retention proof");
  expect(good.archive).toEqual(archive);

  for (const ledger of [
    { ...valid.ledger, nativeDeliveryFailures: undefined },
    {
      ...valid.ledger,
      nativeDeliveryReports: 1,
      archive: { ...archive, objects: archive.objects - 1 },
    },
    { ...valid.ledger, nativeDeliveryFailures: 3 },
  ])
    expect((await inspect(ledger)).limits).toBeNull();
});

test("the Dec 2 judge rejects stripped or inconsistent retention metadata even from the ledger signer", async () => {
  const day = "2026-12-02";
  const valid = await Effect.runPromise(fixture(day));
  const archive = valid.ledger.archive;

  if (!archive) throw new Error("Forward fixture is missing retention proof");

  const traffic = await Effect.runPromise(
    projectBristolTraffic(
      valid.raw,
      JSON.stringify(valid.manifest),
      fixtureBucket,
      JSON.stringify(valid.join),
      fixtureKey,
    ),
  );

  const trafficWire = await Effect.runPromise(signBristolProjection(traffic, r2.privateKey));

  const ledgerWire = await Effect.runPromise(
    signBristolProjection(valid.ledger, vercel.privateKey),
  );

  const rejected = (wire: string) =>
    Effect.runPromise(
      Effect.isFailure(
        judgeProjectedBristol(day, wire, trafficWire, vercel.publicKey, r2.publicKey),
      ),
    );

  // Altering a valid digest after signing must invalidate the source signature.
  expect(await rejected(ledgerWire.replace(archive.ciphertextSha256, "9".repeat(64)))).toBe(true);

  for (const modified of [
    undefined,
    { ...archive, day: "2026-12-01" },
    { ...archive, objects: archive.objects + 1 },
    { ...archive, bytes: archive.objects - 1 },
    { ...archive, bytes: 2 * 1024 * 1024 + 1 },
    { ...archive, manifestSha256: archive.manifestSha256.toUpperCase() },
    { ...archive, ciphertextSha256: undefined },
  ]) {
    // Sign independently of the production encoder to exercise the judge's own validation.
    const body = JSON.stringify({ ...valid.ledger, archive: modified });

    const bytes = Buffer.from(
      JSON.stringify(["junkyard-index/bristol-observation/v1", valid.ledger.kind, day, body]),
    );

    const signature = sign(null, bytes, vercel.privateKey).toString("base64url");
    expect(await rejected(JSON.stringify({ body, signature }))).toBe(true);
  }
});

test("forward raw IDs and report bodies agree with both verified sources for complete and corrupted days", async () => {
  const source = await Effect.runPromise(fixture("2026-12-02"));
  const deploys = new Set([fixtureDeployment]);
  const ledger = await Effect.runPromise(signBristolProjection(source.ledger, vercel.privateKey));
  await expect(
    Effect.runPromise(closeBristolDay(source.evidence, source.capture, deploys)),
  ).rejects.toThrow();
  const reports = source.capture.reports;
  const first = reports[0];
  const last = reports[1];

  if (!first || !last || !source.retained)
    throw Error("Forward oracle requires two native source steps");

  for (const input of [
    reports,
    reports.slice(0, 1),
    [
      { ...first, uploadedAt: last.uploadedAt },
      { ...last, uploadedAt: first.uploadedAt },
    ],
    [{ ...first, report: { ...first.report, rows: first.report.rows.slice(1) } }, last],
  ]) {
    const capture = { ...source.capture, reports: input };
    const archived = fixtureArchive(capture);

    const original = await Effect.runPromise(
      closeBristolDay(source.evidence, capture, deploys, source.retained),
    );

    const traffic = await Effect.runPromise(
      projectBristolTraffic(
        archived.raw,
        JSON.stringify(archived.manifest),
        fixtureBucket,
        JSON.stringify(source.join),
        fixtureKey,
      ),
    );

    const wire = await Effect.runPromise(signBristolProjection(traffic, r2.privateKey));

    const reconstructed = await Effect.runPromise(
      judgeProjectedBristol("2026-12-02", ledger, wire, vercel.publicKey, r2.publicKey),
    );

    expect(original).toEqual(reconstructed);

    if (input === reports) expect(original.limits?.hostCeiling).toBe(5);
    else expect(original.unresolved).toContain("native-dispatches-versus-r2");
  }
});
