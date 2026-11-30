import { summarizeObservedHour } from "../../src/server/search-hour-bucket";
export { summarizeObservedHour } from "../../src/server/search-hour-bucket";
import { Redis } from "@upstash/redis";
import { link, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  SHADOW_DURATION,
  SHADOW_RETENTION,
  shadowStart,
} from "../../src/lib/search-shadow-window";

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
