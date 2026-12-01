import { Schema } from "effect";

export const LedgerIssue = Schema.Literals([
  "source-run-publication",
  "workflow-history-or-deployment",
  "missing-chunk-steps",
  "chunk-retry-or-open-history",
]);

export const ObservationDay = Schema.Literals(["2026-11-30", "2026-12-01", "2026-12-02"]);
export const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const runCounts = Schema.Array(Schema.Natural).check(Schema.isMaxLength(16));

export const BristolRetentionArchive = Schema.Struct({
  day: Schema.Literal("2026-12-02"),
  objects: Schema.Natural.check(Schema.isBetween({ minimum: 1, maximum: 1256 })),
  bytes: Schema.Natural.check(Schema.isBetween({ minimum: 1, maximum: 2 * 1024 * 1024 })),
  manifestSha256: Digest,
  ciphertextSha256: Digest,
}).check(Schema.makeFilter(({ bytes, objects }) => bytes >= objects && bytes <= objects * 16384));

export const LedgerProjection = Schema.Struct({
  kind: Schema.Literal("bristol-ledger-v1"),
  day: ObservationDay,
  acceptedRuns: Schema.Natural,
  pagesByRun: runCounts,
  chunks: Schema.Natural,
  logClosed: Schema.Boolean,
  nativeDeliveryReports: Schema.optional(Schema.Natural.check(Schema.isLessThanOrEqualTo(1000))),
  nativeDeliveryFailures: Schema.optional(Schema.Natural.check(Schema.isLessThanOrEqualTo(1000))),
  archive: Schema.optional(BristolRetentionArchive),
  issues: Schema.Array(LedgerIssue),
  joinDigest: Digest,
}).check(
  Schema.makeFilter((ledger) =>
    ledger.day === "2026-12-02"
      ? ledger.archive !== undefined &&
        ledger.chunks > 0 &&
        ledger.chunks <= 256 &&
        ledger.nativeDeliveryReports !== undefined &&
        ledger.archive.objects === ledger.chunks + ledger.nativeDeliveryReports
      : ledger.archive === undefined,
  ),
);

const n = Schema.Natural;

export const TrafficIssue = Schema.Literals([
  "report-upload-outside-manifest",
  "unexpected-bristol-host",
  "shared-host-contributor",
  "native-dispatches-versus-r2",
  "send-or-completion-outside-chunk",
]);

const Group = Schema.Struct({
  source: Digest,
  host: Digest,
  yard: Schema.NullOr(Digest),
  dispatched: n,
  cached: n,
  unanswered: n,
  forbidden: n,
  rateLimited: n,
  challenged: n,
  withoutYard: n,
  browserDispatches: n,
});

export const TrafficProjection = Schema.Struct({
  kind: Schema.Literal("bristol-traffic-v1"),
  day: ObservationDay,
  joinDigest: Digest,
  rawSha256: Digest,
  manifestSha256: Digest,
  windowClosed: Schema.Boolean,
  host: n,
  yard: n,
  timed: n,
  incomplete: n,
  unconfirmed: n,
  minimumGapMs: Schema.NullOr(Schema.Int),
  reports: n,
  missingFailures: n,
  nativeDeliveryReports: Schema.optional(n),
  outsideChunk: n,
  pagesByRun: Schema.Array(n).check(Schema.isMaxLength(16)),
  reportsByChunk: Schema.Array(n).check(Schema.isMaxLength(256)),
  issues: Schema.Array(TrafficIssue),
  groups: Schema.Array(Group).check(Schema.isMaxLength(4000)),
});
