import { z } from "zod/v4";
import { SsrReceipt } from "./search-ssr-receipt";
import { ShadowSubmission } from "~/lib/search-shadow-batch";
import { SHADOW_BUCKET_LIMIT } from "./search-shadow-collector";
const stored = z
  .object({
    provenance: z.literal("browser-reported"),
    receivedAt: z.number().int(),
    submission: ShadowSubmission,
  })
  .strict();
const observedCount = z.coerce.number().int().nonnegative();
const hour = z.tuple([
  z
    .array(
      z.union([
        stored,
        z.string().transform((str, ctx) => {
          try {
            return stored.parse(JSON.parse(str));
          } catch {
            ctx.addIssue({ code: "custom", message: "Invalid stored record" });
            return z.NEVER;
          }
        }),
      ]),
    )
    .max(SHADOW_BUCKET_LIMIT),
  z.array(z.union([z.string(), z.number()])),
]);
export function summarizeObservedHour(value: unknown) {
  const [records, rawCounts] = hour.parse(value);
  const limits = { batch: 0, capacity: 0, invalid: 0, oversized: 0, clock: 0 };
  const name = z.enum(["batch", "capacity", "invalid", "oversized", "clock"]);
  if (rawCounts.length % 2 !== 0)
    throw new Error("Malformed search observation counters.");
  for (let i = 0; i < rawCounts.length; i += 2)
    limits[name.parse(rawCounts[i])] = observedCount.parse(rawCounts[i + 1]);
  if (limits.batch !== records.length)
    throw new Error(
      "Stored observations disagree with the accepted-batch counter.",
    );
  const coverage = {
    completeBackendPages: 0,
    fullyMountedPages: 0,
    partiallyMountedPages: 0,
    unobservedMounts: 0,
    mountedCards: 0,
    unverifiedPageLengths: 0,
    nonemptyBackendPages: 0,
    outsidePanel: 0,
    unknownGrant: 0,
    invalidPages: 0,
    auxiliary: 0,
    oversizedPages: 0,
    oversizedBatches: 0,
    unpairedBatches: 0,
  };
  for (const { submission: b } of records) {
    if (b.kind !== "paired") {
      if (b.kind === "unpaired") coverage.unpairedBatches++;
      else coverage.oversizedBatches++;
      continue;
    }
    for (const p of b.pages) {
      const count = p.orderedVins.length;
      const remaining = Math.max(
        0,
        p.total - p.effectivePage * p.effectiveHitsPerPage,
      );
      const complete =
        p.effectiveHitsPerPage > 0 &&
        (count === p.effectiveHitsPerPage ||
          (p.countPrecision === "exact" &&
            count === Math.min(p.effectiveHitsPerPage, remaining)));
      if (complete) {
        coverage.completeBackendPages++;
        if (count > 0) coverage.nonemptyBackendPages++;
      } else coverage.unverifiedPageLengths++;
      if (p.mounted) {
        coverage.mountedCards += p.mounted.positions.length;
        if (
          complete &&
          p.mounted.positions.length ===
            Math.min(count, p.mounted.visibleLimit ?? count)
        )
          coverage.fullyMountedPages++;
        else coverage.partiallyMountedPages++;
      } else coverage.unobservedMounts++;
    }
    coverage.outsidePanel += b.outsidePanel;
    coverage.unknownGrant += b.unknownGrant;
    coverage.invalidPages += b.invalidPages;
    coverage.auxiliary += b.auxiliary;
    coverage.oversizedPages += b.oversized;
  }
  return { limits, coverage, records };
}
export function decodeSsrHour(raw: unknown, from: number) {
  const [items, pairs] = z
    .tuple([
      z.array(z.union([z.string(), SsrReceipt])).max(SHADOW_BUCKET_LIMIT),
      z.array(z.union([z.string(), z.number()])).max(4),
    ])
    .parse(raw);
  const counts = new Map<string, number>();
  if (pairs.length % 2) throw new Error("Incomplete SSR evidence counters");
  for (let i = 0; i < pairs.length; i += 2) {
    const key = z.enum(["batch", "capacity"]).parse(pairs[i]);
    if (counts.has(key)) throw new Error("Repeated SSR evidence counter");
    counts.set(
      key,
      z.coerce
        .number()
        .int()
        .nonnegative()
        .parse(pairs[i + 1]),
    );
  }
  const records = items.map((item) =>
    typeof item === "string" ? SsrReceipt.parse(JSON.parse(item)) : item,
  );
  if (
    records.length !== (counts.get("batch") ?? 0) ||
    records.some((r) => r.sentAt < from || r.sentAt >= from + 3600000)
  )
    throw new Error("SSR evidence hour or stored count differs");
  return { from, capacity: counts.get("capacity") ?? 0, records };
}
