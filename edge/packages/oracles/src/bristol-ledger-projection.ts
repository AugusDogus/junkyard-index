import { createHash, createHmac } from "node:crypto";
import { Effect, Redacted, Schema } from "effect";
import { BristolDayEvidence, dayMs, deliveryHorizonMs, utcStart } from "./bristol-day-evidence.ts";
import { LedgerIssue, sourceWindows } from "./bristol-source-windows.ts";
import { CaptureFailed } from "./private-capture.ts";

export const ObservationDay = Schema.Literals(["2026-11-30", "2026-12-01"]);
export const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const runCounts = Schema.Array(Schema.Natural).check(Schema.isMaxLength(16));

const LedgerProjection = Schema.Struct({
  kind: Schema.Literal("bristol-ledger-v1"),
  day: ObservationDay,
  acceptedRuns: Schema.Natural,
  pagesByRun: runCounts,
  chunks: Schema.Natural,
  logClosed: Schema.Boolean,
  issues: Schema.Array(LedgerIssue),
  joinDigest: Digest,
});

export const PrivateBristolJoin = Schema.Struct({
  day: ObservationDay,
  runCount: Schema.Natural.check(Schema.isLessThanOrEqualTo(16)),
  steps: Schema.Array(
    Schema.Struct({ run: Schema.Natural, start: Schema.Natural, end: Schema.Natural }),
  ).check(Schema.isMaxLength(256)),
  failedReports: Schema.Array(Digest).check(Schema.isMaxLength(1000)),
});

export const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

export const reportTag = (
  secret: Redacted.Redacted<string>,
  day: typeof ObservationDay.Type,
  id: string,
) =>
  createHmac("sha256", Redacted.value(secret))
    .update(JSON.stringify(["bristol-report-v1", day, id]))
    .digest("hex");

export function projectBristolLedger(
  input: typeof BristolDayEvidence.Type,
  deployments: ReadonlySet<string>,
  secret: Redacted.Redacted<string>,
) {
  return Effect.gen(function* () {
    const day = yield* Schema.decodeUnknownEffect(ObservationDay)(input.day);
    const start = utcStart(day);

    if (Buffer.byteLength(Redacted.value(secret)) < 32)
      return yield* new CaptureFailed({
        message: "The Bristol projection requires a project-owned HMAC key of at least 32 bytes.",
      });

    if (start === null || input.runs.length > 16 || input.failedReportIds.length > 1000)
      return yield* new CaptureFailed({
        message: "Bristol source ledger exceeds its fixed observation bounds.",
      });
    const index = new Map(input.runs.map(({ run }, i) => [run.runId, i]));

    if (index.size !== input.runs.length)
      return yield* new CaptureFailed({
        message:
          "Bristol source ledger repeats a run identity. Reconcile the source receipts before projection.",
      });
    const { steps, unresolved } = sourceWindows(input, deployments, start);

    if (steps.length > 256)
      return yield* new CaptureFailed({
        message:
          "The Bristol workflow has more than 256 distinct chunk windows. Reconcile the source ledger before projection.",
      });

    const windows = yield* Effect.forEach(steps, (step) => {
      const run = index.get(step.run);

      return run === undefined
        ? Effect.fail(
            new CaptureFailed({ message: "Workflow step references an unknown source run." }),
          )
        : Effect.succeed({ run, start: step.start, end: step.end });
    });

    const join = {
      day,
      runCount: index.size,
      steps: windows,
      failedReports: input.failedReportIds.map((id) => reportTag(secret, day, id)),
    } satisfies typeof PrivateBristolJoin.Type;

    const ledger = {
      kind: "bristol-ledger-v1",
      day,
      acceptedRuns: input.runs.filter(
        ({ run }) =>
          run.status === "success" && run.acceptance === "accepted" && run.publishedAt !== null,
      ).length,
      pagesByRun: input.runs.map(({ run }) => run.pages),
      chunks: windows.length,
      logClosed:
        input.logUntil >= start + dayMs + deliveryHorizonMs && input.capturedAt >= input.logUntil,
      issues: [...unresolved].sort(),
      joinDigest: sha256(JSON.stringify(join)),
    } satisfies typeof LedgerProjection.Type;

    return { ledger, join };
  });
}
