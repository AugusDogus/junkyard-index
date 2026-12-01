import { Schema } from "effect";
import { CandidateReader } from "./candidate-reader.ts";
import { WorkerPage } from "./candidate-slot.ts";
import { HourlyReport } from "./hourly-shadow-verdict.ts";
import { WINDOW_START } from "./hourly-shadow-inputs.ts";

const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const natural = Schema.Natural;

const version = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u),
);

const checkpoint = Schema.Struct({
  revision: sha,
  acceptedDays: natural,
  latestCommitMs: Schema.NullOr(natural),
});

const position = { record: natural, ordinal: natural, logRow: natural };

const comparison = Schema.Struct({
  ...position,
  elapsedMs: natural,
  observedCount: natural,
  candidateCount: natural,
  observedPrecision: Schema.Literals(["exact", "estimated", "unknown"]),
  slot: natural.check(Schema.isLessThanOrEqualTo(15)),
  orderedPageMatches: Schema.Boolean,
  missingFromPage: natural,
  extraOnPage: natural,
  independent: Schema.Struct({ n: natural, missing: natural, unexpected: natural, sha256: sha }),
  workerMatchesSqlPage: Schema.Boolean,
  workerReturnedExcluded: natural,
  currentEligibilityAgrees: Schema.Boolean,
});

const index = natural.check(Schema.isLessThanOrEqualTo(47));

export const CandidateWitness = Schema.Struct({
  version: Schema.Literal(1),
  windowStart: Schema.Literal(WINDOW_START),
  index,
  buyerSha256: sha,
  workerVersion: version,
  archivedAt: natural,
  startedAt: natural,
  finishedAt: natural,
  delayFromHourCloseMs: natural,
  crossedNextHourClose: Schema.Boolean,
  readerSurface: Schema.NullOr(CandidateReader),
  measured: Schema.Array(
    Schema.Struct({
      slot: natural.check(Schema.isLessThanOrEqualTo(15)),
      requestSha256: sha,
      receiptSha256: sha,
      challenge: sha,
      startedAt: natural,
      finishedAt: natural,
      elapsedMs: natural,
      result: WorkerPage,
    }),
  ).check(Schema.isMaxLength(16)),
  candidate: Schema.Struct({
    hourIndex: index,
    matchedPages: natural,
    unmatchedOrPartialPages: natural,
    scanLimit: Schema.Literal(2),
    workerRequestLimit: Schema.Literal(16),
    grantIdentity: Schema.Literal("unverified"),
    observedInventoryGeneration: Schema.Literal("unverified"),
    gatedDays: Schema.Literal(0),
    status: HourlyReport.fields.candidate.fields.status,
    before: Schema.NullOr(checkpoint),
    after: Schema.NullOr(checkpoint),
    comparisons: Schema.Array(comparison).check(Schema.isMaxLength(4096)),
    unavailable: Schema.Array(
      Schema.Struct({
        ...position,
        reason: Schema.Literals([
          "replica-sort",
          "hidden-page-above-worker-limit",
          "unrepresentable-service-filter",
          "unsupported-effective-parameters",
          "independent-scan-budget",
          "worker-request-budget",
          "worker-unavailable",
          "snapshot-or-budget-unavailable",
        ]),
      }),
    ).check(Schema.isMaxLength(4096)),
  }),
});

export type CandidateWitness = typeof CandidateWitness.Type;
