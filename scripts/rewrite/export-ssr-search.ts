import { decodeSsrHour } from "../../src/server/search-hour-bucket";
export { decodeSsrHour } from "../../src/server/search-hour-bucket";
import { Redis } from "@upstash/redis";
import { link, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  shadowStart,
  SHADOW_DURATION,
  SHADOW_RETENTION,
} from "../../src/lib/search-shadow-window";

if (import.meta.main) {
  const [utc, file] = process.argv.slice(2),
    start = Date.parse(utc ?? ""),
    now = Date.now();
  if (
    !file ||
    shadowStart(utc, start) !== start ||
    now < start + SHADOW_DURATION ||
    now >= start + SHADOW_DURATION + SHADOW_RETENTION
  )
    throw new Error(
      "Pass the completed SSR evidence window start and a new private output filename before expiry.",
    );
  const redis = Redis.fromEnv({ retry: { retries: 0 } }),
    hours = [];
  for (let index = 0; index < 48; index++) {
    const key =
      "junkyard-index:rewrite:server-search:v1:{" + start + ":" + index + "}";
    const raw = await redis.eval(
      "return {redis.call('LRANGE',KEYS[1],0,63),redis.call('HGETALL',KEYS[2])}",
      [key + ":records", key + ":counts"],
      [],
    );
    hours.push(decodeSsrHour(raw, start + index * 3600000));
  }
  const temp = await mkdtemp(join(dirname(file), ".ssr-"));
  try {
    const target = join(temp, "archive.json");
    await writeFile(
      target,
      JSON.stringify({
        version: 1,
        start,
        end: start + SHADOW_DURATION,
        hours,
      }),
      { flag: "wx", mode: 0o600 },
    );
    await link(target, file);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  console.log(
    JSON.stringify({
      hours: hours.length,
      receipts: hours.reduce((n, h) => n + h.records.length, 0),
      capacity: hours.reduce((n, h) => n + h.capacity, 0),
    }),
  );
}
