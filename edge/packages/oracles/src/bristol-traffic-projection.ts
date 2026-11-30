import { createHmac } from "node:crypto";
import { Effect, Redacted, Schema } from "effect";
import { dayMs, deliveryHorizonMs } from "./bristol-day-evidence.ts";
import {
  Digest,
  ObservationDay,
  PrivateBristolJoin,
  reportTag,
  sha256,
} from "./bristol-ledger-projection.ts";
import { readBristolArchive } from "./bristol-archive-manifest.ts";
import { summarizeTraffic } from "./crawl-traffic-summary.ts";
import { CaptureFailed } from "./private-capture.ts";

const n = Schema.Natural;

const Issues = Schema.Literals([
  "report-upload-outside-manifest",
  "unexpected-bristol-host",
  "shared-host-contributor",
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

const TrafficProjection = Schema.Struct({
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
  outsideChunk: n,
  pagesByRun: Schema.Array(n).check(Schema.isMaxLength(16)),
  reportsByChunk: Schema.Array(n).check(Schema.isMaxLength(256)),
  issues: Schema.Array(Issues),
  groups: Schema.Array(Group).check(Schema.isMaxLength(4000)),
});

// This adapter runs only at the R2 data owner. No workflow IDs, absolute
// per-attempt times, report IDs, or raw records leave in the projection.
export function projectBristolTraffic(
  raw: string,
  manifest: string,
  bucket: string,
  wireJoin: string,
  secret: Redacted.Redacted<string>,
) {
  return Effect.gen(function* () {
    const join = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PrivateBristolJoin))(
      wireJoin,
      { onExcessProperty: "error" },
    );

    if (
      Buffer.byteLength(Redacted.value(secret)) < 32 ||
      join.steps.some((s) => s.run >= join.runCount || s.end < s.start)
    )
      return yield* new CaptureFailed({
        message: "The private join has invalid source windows or its HMAC key is too short.",
      });
    const { capture, manifestSha256, rawSha256 } = yield* readBristolArchive(raw, manifest, bucket);

    const day = join.day,
      start = Date.parse(day + "T00:00:00Z"),
      utcDay = start / dayMs;

    const open = Date.parse(capture.from),
      close = Date.parse(capture.until);

    const summary = yield* summarizeTraffic(capture);
    const pacing = summary.bristolPacing.find((d) => d.utcDay === utcDay);
    const pagesByRun = Array.from({ length: join.runCount }, () => 0);
    const reportsByChunk = join.steps.map(() => 0);
    const unresolved = new Set<typeof Issues.Type>();
    const tags = new Set<string>();

    let reports = 0,
      yard = 0,
      timed = 0,
      incomplete = 0,
      unconfirmed = 0,
      outsideChunk = 0;

    for (const { report, uploadedAt } of capture.reports) {
      const at = Date.parse(uploadedAt);

      if (!Number.isFinite(at) || at < open || at >= close)
        unresolved.add("report-upload-outside-manifest");
      const ordinary = report.source === "alshned";

      if (ordinary) tags.add(reportTag(secret, day, report.id));

      const rows = report.rows.filter(
        (row) => row.host === "alshnedauto.com" && row.outcome.kind !== "cached",
      );

      const contributes = rows.some((row) => row.utcDay === utcDay);

      if (contributes) reports++;

      if (!ordinary) {
        if (contributes) unresolved.add("shared-host-contributor");
        continue;
      }

      if (
        report.rows.some(
          (row) =>
            row.utcDay === utcDay &&
            row.host !== "alshnedauto.com" &&
            row.outcome.kind !== "cached",
        )
      )
        unresolved.add("unexpected-bristol-host");

      if (rows.length === 0) continue;
      const matches = join.steps.flatMap((s, i) => (s.start <= at && at <= s.end ? [i] : []));
      const index = matches.length === 1 ? matches[0] : undefined;
      const step = index === undefined ? undefined : join.steps[index];

      if (!step && !contributes) continue;

      if (index !== undefined) reportsByChunk[index] = (reportsByChunk[index] ?? 0) + 1;
      else outsideChunk++;

      for (const row of rows) {
        const today = row.utcDay === utcDay,
          success =
            row.outcome.kind === "response" && row.outcome.status === 200 && !row.outcome.challenge;

        if (today && row.yard === "bristol") yard += row.count;

        if (today && !success) unconfirmed += row.count;

        if (!row.timing) continue;
        const [sent, complete] = row.timing;

        if (today) timed++;

        if (today && complete === null) incomplete++;

        if (!step || sent < step.start || complete === null || complete > at) {
          unresolved.add("send-or-completion-outside-chunk");
          continue;
        }

        if (success) pagesByRun[step.run] = (pagesByRun[step.run] ?? 0) + 1;
      }
    }

    const tag = (role: string, id: string) =>
      createHmac("sha256", Redacted.value(secret))
        .update(JSON.stringify(["ordinary-group-v1", day, role, id]))
        .digest("hex");

    const groups = summary.sourceHostYardDays.flatMap(
      ({ source, host, yard: yardCode, utcDay: groupDay, ...counts }) =>
        groupDay === utcDay
          ? [
              {
                source: tag("source", source),
                host: tag("host", host),
                yard:
                  yardCode === null ? null : tag("source-yard", JSON.stringify([source, yardCode])),
                ...counts,
              },
            ]
          : [],
    );

    const projected = {
      kind: "bristol-traffic-v1",
      day,
      joinDigest: sha256(JSON.stringify(join)),
      rawSha256,
      manifestSha256,
      windowClosed: open <= start && close >= start + dayMs + deliveryHorizonMs,
      host: pacing?.observed ?? 0,
      yard,
      timed,
      incomplete,
      unconfirmed,
      minimumGapMs: pacing?.minimumGapMs ?? null,
      reports,
      missingFailures: join.failedReports.filter((tagged) => !tags.has(tagged)).length,
      outsideChunk,
      pagesByRun,
      reportsByChunk,
      issues: [...unresolved].sort(),
      groups,
    } satisfies typeof TrafficProjection.Type;

    return yield* Schema.decodeUnknownEffect(TrafficProjection)(projected, {
      onExcessProperty: "error",
    });
  });
}
