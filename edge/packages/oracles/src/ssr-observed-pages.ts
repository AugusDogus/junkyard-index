import { Schema } from "effect";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { ArchivedLog, archivedPanelOrdinals, compareShadowBatch } from "./shadow-log-page.ts";
import { ObservedPage } from "./shadow-observation-page.ts";
import { WINDOW_START, WINDOW_END, HOUR_MS } from "./hourly-shadow-inputs.ts";

const n = Schema.Natural;

const paired = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("paired"),
  sentAt: n,
  grant: Schema.Struct({
    credential: Schema.Literal("unrestricted-server"),
    tier: Schema.Literals(["free", "lite", "full"]),
    visibleLimit: Schema.Literal("unknown"),
    hiddenSources: Schema.Array(IngestionSource).check(
      Schema.makeFilter((a) => new Set(a).size === a.length),
    ),
  }),
  batchSize: n.check(Schema.isLessThanOrEqualTo(64)),
  auxiliary: n,
  outsidePanel: n,
  invalidPages: n,
  unknownGrant: Schema.Literal(0),
  oversized: n,
  pages: Schema.Array(ObservedPage),
}).check(
  Schema.makeFilter(
    (b) =>
      b.pages.length + b.auxiliary + b.outsidePanel + b.invalidPages + b.oversized ===
        b.batchSize &&
      new Set(b.pages.map((p) => p.ordinal)).size === b.pages.length &&
      b.pages.every(
        (p) =>
          p.ordinal < b.batchSize && !p.mounted && p.orderedVins.length <= p.effectiveHitsPerPage,
      ),
  ),
);

const receipt = Schema.Struct({
  version: Schema.Literal(1),
  path: Schema.Literal("signed-in-ssr"),
  sentAt: n,
  receivedAt: n,
  batch: Schema.Union([
    paired,
    Schema.Struct({
      version: Schema.Literal(1),
      sentAt: n,
      kind: Schema.Literals(["unpaired", "oversized-batch"]),
    }),
  ]),
});

export const SsrArchive = Schema.Struct({
  version: Schema.Literal(1),
  start: Schema.Literal(WINDOW_START),
  end: Schema.Literal(WINDOW_END),
  hours: Schema.Array(
    Schema.Struct({
      from: n,
      capacity: n,
      records: Schema.Array(receipt).check(Schema.isMaxLength(64)),
    }),
  ).check(Schema.isBetweenLength(48, 48)),
}).check(
  Schema.makeFilter((a) =>
    a.hours.every(
      (h, i) =>
        h.from === a.start + i * HOUR_MS &&
        h.records.every(
          (r) =>
            r.sentAt === r.batch.sentAt &&
            r.sentAt >= h.from &&
            r.sentAt < h.from + HOUR_MS &&
            r.receivedAt >= r.sentAt &&
            r.receivedAt < a.end,
        ),
    ),
  ),
);

export function matchSsrPages(
  archive: typeof SsrArchive.Type,
  logs: readonly (typeof ArchivedLog.Type)[],
  covered: readonly boolean[],
) {
  const claimants = new Map<number, number>();

  const batches = archive.hours.flatMap((h, hour) =>
    h.records.flatMap((r, record) => {
      const b = r.batch;

      if (b.kind !== "paired" || !b.pages.length) return [];
      const possible = [];

      // Use the existing ten-minute collector clock allowance on both sides. Every compatible
      // clipped log row remains a collision, even if another row carries the entire original query.
      for (const [i, log] of logs.entries()) {
        const t = Date.parse(log.timestamp);

        if (
          t < r.sentAt - 600999 ||
          t > r.receivedAt + 600000 ||
          log.method !== "POST" ||
          log.status !== "200" ||
          log.pathname !== "/1/indexes/*/queries"
        )
          continue;

        if (compareShadowBatch(b, log) === "different") continue;
        possible.push(i);
        claimants.set(i, (claimants.get(i) ?? 0) + 1);
      }

      return [{ hour, record, b, possible, receivedAt: r.receivedAt, sentAt: r.sentAt }];
    }),
  );

  return batches.map(({ hour, record, b, possible, receivedAt, sentAt }) => {
    const index = possible[0],
      log = logs[index ?? -1];

    const scope = log && archivedPanelOrdinals(log);
    const observedOrdinals = b.pages.map((p) => p.ordinal);
    // Both transport endpoints use trusted clocks, but a complete bracket must cover the
    // whole uncertainty interval, including adjacent slices for unusually long requests.
    const endHour = Math.floor((receivedAt - archive.start) / HOUR_MS);

    const coverage = Array.from({ length: endHour - hour + 1 }, (_, i) => covered[hour + i]).every(
      Boolean,
    );

    const reason = !coverage
      ? "incomplete-log-coverage"
      : !log || index === undefined
        ? "missing-log-row"
        : possible.length !== 1 || claimants.get(index) !== 1
          ? "ambiguous-log-row"
          : Date.parse(log.timestamp) < archive.start ||
              Date.parse(log.timestamp) >= archive.end ||
              Math.floor((Date.parse(log.timestamp) - archive.start) / (24 * HOUR_MS)) !==
                Math.floor((sentAt - archive.start) / (24 * HOUR_MS))
            ? "outside-window"
            : !scope ||
                scope.length !== observedOrdinals.length ||
                !observedOrdinals.every((o) => scope.includes(o))
              ? "incomplete-reviewed-request"
              : "confirmed";

    return { hour, record, batch: b, reason, logRow: index ?? -1, sentAt };
  });
}

export const isWholeObservedPage = (p: typeof ObservedPage.Type) =>
  p.effectiveHitsPerPage > 0 &&
  (p.countPrecision === "exact"
    ? p.orderedVins.length ===
      Math.min(
        p.effectiveHitsPerPage,
        Math.max(0, p.total - p.effectivePage * p.effectiveHitsPerPage),
      )
    : p.orderedVins.length === p.effectiveHitsPerPage);
