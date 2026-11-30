import { Schema } from "effect";
import { ArchivedLog, compareShadowBatch, archivedPanelOrdinals } from "./shadow-log-page.ts";

import { PairedSubmission } from "./shadow-observation-page.ts";

const hour = 3_600_000;
const latency = 600_000;
const minute = 60_000;
const natural = Schema.Natural;

const dropped = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literals(["unpaired", "oversized-batch"]),
  sentAt: natural,
});

const record = Schema.Struct({
  provenance: Schema.Literal("browser-reported"),
  receivedAt: natural,
  submission: Schema.Union([PairedSubmission, dropped]),
});

export const ShadowBucket = Schema.Struct({
  records: Schema.Array(record).check(Schema.isMaxLength(64)),
  limits: Schema.Struct({
    batch: natural,
    clock: natural,
    capacity: natural,
    invalid: natural,
    oversized: natural,
  }),
  coverage: Schema.Json,
}).check(Schema.makeFilter((h) => h.limits.batch === h.records.length));

export const ShadowExport = Schema.Struct({
  version: Schema.Literal(1),
  start: natural,
  end: natural,
  summary: Schema.Json,
  hours: Schema.Array(ShadowBucket),
}).check(
  Schema.makeFilter(
    (w) =>
      w.start % hour === 0 &&
      w.end === w.start + 48 * hour &&
      w.hours.length === 48 &&
      w.hours.every((h, n) =>
        h.records.every(
          (r) =>
            r.receivedAt >= w.start + n * hour &&
            r.receivedAt < w.start + (n + 1) * hour &&
            r.submission.sentAt >= w.start &&
            r.submission.sentAt < w.end &&
            Math.abs(r.receivedAt - r.submission.sentAt) <= latency,
        ),
      ),
  ),
);

type Log = typeof ArchivedLog.Type;

type Match = {
  index: number;
  evidence: Exclude<ReturnType<typeof compareShadowBatch>, "different">;
};

const physical = (log: Log) =>
  log.method === "POST" && log.status === "200" && log.pathname === "/1/indexes/*/queries";

function catalog(logs: readonly Log[], start: number, end: number) {
  const minutes = new Map<number, number[]>(),
    panel = new Map<number, readonly number[] | null>();

  const hours = new Set<number>();

  let before = false,
    after = false;

  for (const [index, log] of logs.entries()) {
    const time = Date.parse(log.timestamp);

    if (time <= start - latency - 999) before = true;

    if (time >= end) after = true;

    if (!physical(log) || time < start - latency - 999 || time >= end) continue;
    const key = Math.floor(time / minute);
    const entries = minutes.get(key) ?? [];
    entries.push(index);
    minutes.set(key, entries);

    if (time < start) continue;
    panel.set(index, archivedPanelOrdinals(log));
    hours.add(Math.floor((time - start) / hour));
  }

  return { minutes, panel, hours, bracketed: before && after };
}

function candidates(
  b: typeof PairedSubmission.Type,
  receivedAt: number,
  minutes: Map<number, number[]>,
  logs: readonly Log[],
) {
  const out: Match[] = [];
  // Algolia timestamps have second resolution. Use authoritative receiver time
  // for uniqueness. A forged browser clock must never break a tie.
  const lower = receivedAt - latency - 999;

  for (let key = Math.floor(lower / minute); key <= Math.floor(receivedAt / minute); key++) {
    for (const index of minutes.get(key) ?? []) {
      const log = logs[index];

      if (!log) continue;
      const time = Date.parse(log.timestamp);

      if (time < lower || time > receivedAt) continue;
      const evidence = compareShadowBatch(b, log);

      if (evidence !== "different") out.push({ index, evidence });
    }
  }

  return out;
}

export function corroborate(w: typeof ShadowExport.Type, logs: readonly Log[]) {
  const archive = catalog(logs, w.start, w.end);
  const byLog = new Map<number, number>();

  const claims = w.hours.flatMap((h, hourIndex) =>
    h.records.flatMap((r, recordIndex) => {
      if (r.submission.kind !== "paired" || !r.submission.pages.length) return [];
      const match = candidates(r.submission, r.receivedAt, archive.minutes, logs);

      for (const m of match) byLog.set(m.index, (byLog.get(m.index) ?? 0) + 1);

      return [{ hourIndex, recordIndex, pages: r.submission.pages, match }];
    }),
  );

  const accepted = new Set<number>(),
    days = new Set<number>();

  const counts = {
    completeBatches: 0,
    completePages: 0,
    completeNonemptyPages: 0,
    ambiguousBatches: 0,
    unmatchedBatches: 0,
    truncatedOrInsufficientBatches: 0,
    firstVinOnlyBatches: 0,
    omittedTrustedPages: 0,
  };

  const matches = claims.map(({ hourIndex, recordIndex, pages, match }) => {
    const one = match[0];
    const shared = match.some((m) => (byLog.get(m.index) ?? 0) > 1);

    const status = !one
      ? "unmatched"
      : match.length !== 1 || shared
        ? "ambiguous"
        : !archive.panel.has(one.index)
          ? "unmatched"
          : one.evidence;

    if (status === "unmatched") counts.unmatchedBatches++;
    else if (status === "ambiguous") counts.ambiguousBatches++;
    else if (status === "complete" && one) {
      accepted.add(one.index);
      counts.completeBatches++;
      counts.completePages += pages.length;
      const nonempty = pages.filter((p) => p.orderedVins.length > 0).length;
      counts.completeNonemptyPages += nonempty;

      const observed = logs[one.index];

      if (nonempty && observed)
        days.add(Math.floor((Date.parse(observed.timestamp) - w.start) / (24 * hour)));
      const ordinals = new Set(pages.map((p) => p.ordinal));
      counts.omittedTrustedPages +=
        archive.panel.get(one.index)?.filter((i) => !ordinals.has(i)).length ?? 0;
    } else {
      counts.truncatedOrInsufficientBatches++;

      if (status === "retained-first-vin") counts.firstVinOnlyBatches++;
    }

    return {
      hour: hourIndex,
      record: recordIndex,
      status,
      possibleLogRows: match.map((m) => m.index),
    };
  });

  let unobservedPanelBatches = 0,
    outsidePanelArchiveBatches = 0,
    unscopedArchiveBatches = 0;

  for (const [i, scope] of archive.panel) {
    if (accepted.has(i)) continue;

    if (scope === null) unscopedArchiveBatches++;
    else if (scope.length) unobservedPanelBatches++;
    else outsidePanelArchiveBatches++;
  }

  const hoursWithoutStoredPackets = w.hours.flatMap((h, i) => (h.records.length ? [] : [i]));
  const hoursWithoutArchivedBatches = w.hours.flatMap((_, i) => (archive.hours.has(i) ? [] : [i]));

  const refused = w.hours.reduce(
    (n, h) => n + h.limits.clock + h.limits.invalid + h.limits.oversized + h.limits.capacity,
    0,
  );

  const incomplete = w.hours.reduce(
    (sum, h) =>
      sum +
      h.records.reduce(
        (n, r) =>
          n +
          (r.submission.kind === "paired"
            ? r.submission.oversized + r.submission.invalidPages + r.submission.unknownGrant
            : 1),
        0,
      ),
    0,
  );

  const supported =
    archive.bracketed &&
    days.size === 2 &&
    hoursWithoutArchivedBatches.length === 0 &&
    !counts.unmatchedBatches &&
    !counts.ambiguousBatches &&
    !counts.truncatedOrInsufficientBatches &&
    !counts.omittedTrustedPages &&
    !unscopedArchiveBatches &&
    !unobservedPanelBatches &&
    !refused &&
    !incomplete;

  return {
    summary: {
      ...counts,
      archiveBracketsWindow: archive.bracketed,
      archivePhysicalBatches: archive.panel.size,
      unobservedPanelBatches,
      outsidePanelArchiveBatches,
      unscopedArchiveBatches,
      hoursWithoutStoredPackets,
      hoursWithoutArchivedBatches,
      daysWithNonemptyCorroboration: days.size,
      collectorRefusals: refused,
      incompleteSubmissionsOrPages: incomplete,
      recordedBackendEvidenceSufficient: supported,
      grantIdentity: "unverified",
      mountedVisibility: "unverified",
      inventoryGeneration: "unverified",
      archiveDeliveryCompleteness: "unknown",
    },
    matches,
  };
}
