import { OrdinaryArchiveRelease } from "../ordinary-document.ts";
import { Schema } from "effect";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const uuid = Schema.String.check(Schema.isUUID(4));
const clock = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }));
const count = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

const owner = {
  workflowId: Schema.String.check(
    Schema.isPattern(/^wrun_[A-Za-z0-9]+$/u),
    Schema.isMaxLength(200),
  ),
  deploymentId: Schema.String.check(
    Schema.isPattern(/^dpl_[A-Za-z0-9]+$/u),
    Schema.isMaxLength(200),
  ),
};

export const LittletonRelease = Schema.Struct({ ...OrdinaryArchiveRelease.fields, ...owner });

export type LittletonRelease = typeof LittletonRelease.Type;

const document = Schema.Struct({
  url: Schema.NonEmptyString.check(Schema.isMaxLength(1000)),
  yard: Schema.Literal("littleton"),
  method: Schema.Literals(["GET", "POST"]),
  requestSha256: digest,
  status: Schema.Literal(200),
  sentAt: clock,
  receivedAt: clock,
  finishedAt: clock,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 * 1024 * 1024 })),
  sha256: digest,
});

const checkpoint = Schema.Struct({
  stepId: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  attempt: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  pagesBefore: count,
  pagesAfter: count,
  beforeSha256: digest,
  afterSha256: digest,
  snapshotSha256: digest,
  documents: Schema.NonEmptyArray(document).check(Schema.isMaxLength(40)),
});

export const LittletonManifest = Schema.Struct({
  source: Schema.Literal("littleton"),
  ...owner,
  day: Schema.String,
  legacyRunId: uuid,
  sourceRunId: Schema.NonEmptyString,
  candidateRunId: uuid,
  startedAt: clock,
  completedAt: clock,
  ordinaryClock: Schema.Struct({ commitStartedAt: clock, publishedAt: clock }),
  previous: Schema.Struct({ runId: uuid, publishedAt: clock, accepted: count }),
  pages: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2000 })),
  accepted: count,
  recordsProcessed: count,
  recordsRejected: count,
  recordsExcluded: count,
  duplicateVehicles: Schema.Literal(0),
  vehiclesSha256: digest,
  checkpoints: Schema.NonEmptyArray(checkpoint).check(Schema.isMaxLength(2000)),
});

export type LittletonManifest = typeof LittletonManifest.Type;
