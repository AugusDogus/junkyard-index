import { IngestionSource } from "@junkyard-index/inventory/source";
import { Option, Schema } from "effect";
import { HOUR_MS, WINDOW_END, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { CaptureFailed } from "./private-capture.ts";
import { ObservedRequest, PublicVin } from "./shadow-observation-page.ts";

const natural = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const count = natural.check(Schema.isLessThanOrEqualTo(64));

const page = Schema.Struct({
  ordinal: count,
  request: ObservedRequest,
  effectivePage: natural.check(Schema.isLessThanOrEqualTo(10_000)),
  effectiveHitsPerPage: natural.check(Schema.isLessThanOrEqualTo(1000)),
  total: natural.check(Schema.isLessThanOrEqualTo(100_000_000)),
  countPrecision: Schema.Literals(["exact", "estimated", "unknown"]),
  orderedVins: Schema.Array(PublicVin).check(
    Schema.isMaxLength(1000),
    Schema.makeFilter((vins) => new Set(vins).size === vins.length),
  ),
});

const paired = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("paired"),
  sentAt: natural,
  grant: Schema.Struct({
    credential: Schema.Literal("unrestricted-server"),
    tier: Schema.Literals(["free", "lite", "full"]),
    hiddenSources: Schema.Array(IngestionSource).check(
      Schema.makeFilter((sources) => new Set(sources).size === sources.length),
    ),
    visibleLimit: Schema.Literal("unknown"),
  }),
  batchSize: count,
  auxiliary: count,
  outsidePanel: count,
  invalidPages: count,
  unknownGrant: Schema.Literal(0),
  oversized: count,
  pages: Schema.Array(page).check(Schema.isMaxLength(64)),
}).check(
  Schema.makeFilter(
    (b) =>
      b.pages.length + b.auxiliary + b.outsidePanel + b.invalidPages + b.oversized ===
        b.batchSize &&
      new Set(b.pages.map((p) => p.ordinal)).size === b.pages.length &&
      b.pages.every(
        (p) => p.ordinal < b.batchSize && p.orderedVins.length <= p.effectiveHitsPerPage,
      ),
  ),
);

const receipt = Schema.Struct({
  version: Schema.Literal(1),
  path: Schema.Literal("signed-in-ssr"),
  sentAt: natural,
  receivedAt: natural,
  batch: Schema.Union([
    paired,
    Schema.Struct({
      version: Schema.Literal(1),
      kind: Schema.Literals(["unpaired", "oversized-batch"]),
      sentAt: natural,
    }),
  ]),
}).check(
  Schema.makeFilter(
    (r) =>
      r.sentAt === r.batch.sentAt &&
      r.sentAt <= r.receivedAt &&
      r.receivedAt < WINDOW_END &&
      Buffer.byteLength(JSON.stringify(r)) <= 8192,
  ),
);

const hour = Schema.Struct({
  version: Schema.Literal(1),
  windowStart: Schema.Literal(WINDOW_START),
  index: natural.check(Schema.isLessThanOrEqualTo(47)),
  from: natural,
  capacity: natural,
  records: Schema.Array(receipt).check(Schema.isMaxLength(64)),
}).check(
  Schema.makeFilter(
    (h) =>
      h.from === WINDOW_START + h.index * HOUR_MS &&
      h.records.every((r) => r.sentAt >= h.from && r.sentAt < h.from + HOUR_MS),
  ),
);

export type SsrHour = typeof hour.Type;

const decodeHour = Schema.decodeUnknownOption(hour, { onExcessProperty: "error" });

export function validateSsr(value: Parameters<typeof decodeHour>[0], index: number): SsrHour {
  const decoded = decodeHour(value);

  if (Option.isNone(decoded) || decoded.value.index !== index)
    throw new CaptureFailed({ message: "Invalid SSR evidence for the requested hour." });

  return decoded.value;
}

export function evaluateSsr(hours: readonly SsrHour[]) {
  if (hours.length !== 48)
    throw new CaptureFailed({ message: "SSR evaluation requires all 48 validated hours." });

  const entries = [];
  let receipts = 0;
  let pairedPages = 0;
  let capacity = 0;

  for (const [index, h] of hours.entries()) {
    if (!h || h.index !== index || h.from !== WINDOW_START + index * HOUR_MS)
      throw new CaptureFailed({ message: "SSR evidence hours must cover the window in order." });
    capacity += h.capacity;

    if (!Number.isSafeInteger(capacity))
      throw new CaptureFailed({ message: "SSR capacity exceeds the safe integer range." });
    receipts += h.records.length;

    for (const r of h.records) {
      if (r.batch.kind === "paired") pairedPages += r.batch.pages.length;
    }

    entries.push({ from: h.from, capacity: h.capacity, records: h.records });
  }

  return {
    archive: { version: 1, start: WINDOW_START, end: WINDOW_END, hours: entries },
    receipts,
    pairedPages,
    capacity,
    status: pairedPages > 0 ? "paired-SSR-pages-observed" : "no-paired-SSR-pages-observed",
    gateDays: 0,
  } as const;
}
