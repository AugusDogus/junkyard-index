import { Redis } from "@upstash/redis";
import { link, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod/v4";
import {
  SHADOW_DURATION,
  SHADOW_RETENTION,
  shadowStart,
} from "../../src/lib/search-shadow-window";
import { ShadowSubmission } from "../../src/lib/search-shadow-batch";
import { SHADOW_BUCKET_LIMIT } from "../../src/server/search-shadow-collector";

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
if (import.meta.main) {
  const [utc, filename] = process.argv.slice(2);
  const start = Date.parse(utc ?? ""),
    now = Date.now();
  if (
    !filename ||
    shadowStart(utc, start) !== start ||
    now < start + SHADOW_DURATION ||
    now >= start + SHADOW_DURATION + SHADOW_RETENTION
  )
    throw new Error(
      "Pass the completed 48-hour window's UTC start and a new private output path before records expire.",
    );
  const redis = Redis.fromEnv();
  const hours = [];
  for (let i = 0; i < 48; i++) {
    const bucket =
      "junkyard-index:rewrite:buyer-shadow:v1:{" + start + ":" + i + "}";
    const data = await redis.eval(
      "return {redis.call('LRANGE', KEYS[1], 0, -1), redis.call('HGETALL', KEYS[2])}",
      [bucket + ":records", bucket + ":counts"],
      [],
    );
    hours.push(summarizeObservedHour(data));
  }
  const counts = new Map<string, number>();
  const coverage = new Map<string, number>();
  for (const h of hours) {
    for (const [key, value] of Object.entries(h.limits))
      counts.set(key, (counts.get(key) ?? 0) + value);
    for (const [key, value] of Object.entries(h.coverage))
      coverage.set(key, (coverage.get(key) ?? 0) + value);
  }
  const summary = {
    hoursWithStoredPackets: hours.filter((h) => h.records.length > 0).length,
    collectorCounts: Object.fromEntries(counts),
    pageCoverage: Object.fromEntries(coverage),
    clientDeliveryLoss: "unknown",
    upstreamRejections: "unknown",
    independentlyCorroboratedPages: 0,
  };
  const temporary = await mkdtemp(join(dirname(filename), ".buyer-shadow-"));
  try {
    const stage = join(temporary, "capture.json");
    await writeFile(
      stage,
      JSON.stringify({
        version: 1,
        start,
        end: start + SHADOW_DURATION,
        summary,
        hours,
      }),
      { mode: 0o600, flag: "wx" },
    );
    await link(stage, filename);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  // A missing hour, a lost client submission and an empty hour are not distinguishable from Redis alone.
  console.log(JSON.stringify(summary));
}
