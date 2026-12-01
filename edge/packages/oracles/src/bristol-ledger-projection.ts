import { createHash, createHmac } from "node:crypto";
import { Effect, Redacted, Schema } from "effect";
import { BristolDayEvidence, dayMs, deliveryHorizonMs, utcStart } from "./bristol-day-evidence.ts";
import { sourceWindows } from "./bristol-source-windows.ts";
import { CaptureFailed } from "./private-capture.ts";

import {
  BristolRetentionArchive,
  Digest,
  ObservationDay,
  LedgerProjection,
} from "./bristol-projection-contract.ts";

export const PrivateBristolJoin = Schema.Struct({
  day: ObservationDay,
  runCount: Schema.Natural.check(Schema.isLessThanOrEqualTo(16)),
  steps: Schema.Array(
    Schema.Struct({ run: Schema.Natural, start: Schema.Natural, end: Schema.Natural }),
  ).check(Schema.isMaxLength(256)),
  failedReports: Schema.Array(Digest).check(Schema.isMaxLength(1000)),
  nativeBatches: Schema.optional(
    Schema.Array(
      Schema.Struct({
        tag: Digest,
        step: Schema.Natural.check(Schema.isLessThan(256)),
        rows: Schema.Natural.check(Schema.isBetween({ minimum: 1, maximum: 256 })),
        dispatches: Schema.Natural,
      }),
    ).check(Schema.isMaxLength(1000)),
  ),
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

// Returned by the Vercel retention adapter after decrypting and comparing its day archive.
export type RetainedBristolWindow = {
  deliveries: {
    reports: readonly {
      id: string;
      rows: number;
      dispatches: number;
      owner: { runId: string; stepId: string; attempt: number };
    }[];
    failedReportIds: readonly string[];
  };
  archive: {
    day: string;
    objects: number;
    bytes: number;
    manifestSha256: string;
    ciphertextSha256: string;
  };
};

export function projectBristolLedger(
  input: typeof BristolDayEvidence.Type,
  deployments: ReadonlySet<string>,
  secret: Redacted.Redacted<string>,
  retained?: RetainedBristolWindow,
) {
  return Effect.gen(function* () {
    const day = yield* Schema.decodeUnknownEffect(ObservationDay)(input.day);
    const start = utcStart(day);

    if (Buffer.byteLength(Redacted.value(secret)) < 32)
      return yield* new CaptureFailed({
        message: "The Bristol projection requires a project-owned HMAC key of at least 32 bytes.",
      });

    const failedReportIds = retained?.deliveries.failedReportIds ?? input.failedReportIds;
    const native = retained?.deliveries.reports;

    if (start === null || input.runs.length > 16 || failedReportIds.length > 1000)
      return yield* new CaptureFailed({
        message: "Bristol source ledger exceeds its fixed observation bounds.",
      });

    if ((day === "2026-12-02") !== (native !== undefined))
      return yield* new CaptureFailed({
        message:
          "The forward Bristol day requires native dispatch and terminal receipts from every workflow chunk.",
      });

    if (
      native &&
      (native.length > 1000 || new Set(native.map((batch) => batch.id)).size !== native.length)
    )
      return yield* new CaptureFailed({
        message: "The Bristol dispatch manifest repeats a report or exceeds 1000 reports.",
      });

    const archive = retained
      ? yield* Schema.decodeUnknownEffect(BristolRetentionArchive)(retained.archive, {
          onExcessProperty: "error",
        })
      : undefined;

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

    const stepIndexes = new Map(steps.map((step, i) => [JSON.stringify([step.run, step.id]), i]));

    const nativeBatches = native
      ? yield* Effect.forEach(native, ({ id, rows, dispatches, owner }) => {
          const step = stepIndexes.get(JSON.stringify([owner.runId, owner.stepId]));

          return step === undefined || owner.attempt !== 1
            ? Effect.fail(
                new CaptureFailed({
                  message: "A Bristol plan refers to a foreign or retried native chunk.",
                }),
              )
            : Effect.succeed({ tag: reportTag(secret, day, id), step, rows, dispatches });
        })
      : undefined;

    const join = {
      day,
      runCount: index.size,
      steps: windows,
      failedReports: failedReportIds.map((id) => reportTag(secret, day, id)),
      nativeBatches,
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
      nativeDeliveryReports: native?.length,
      nativeDeliveryFailures: native ? failedReportIds.length : undefined,
      archive,
      logClosed:
        input.logUntil >= start + dayMs + deliveryHorizonMs && input.capturedAt >= input.logUntil,
      issues: [...unresolved].sort(),
      joinDigest: sha256(JSON.stringify(join)),
    } satisfies typeof LedgerProjection.Type;

    return { ledger: yield* Schema.decodeUnknownEffect(LedgerProjection)(ledger), join };
  });
}
