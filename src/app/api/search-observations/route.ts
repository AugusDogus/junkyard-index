import { Redis } from "@upstash/redis";
import { browserShadowSchedule } from "~/lib/search-shadow-window";
import { env } from "~/env";
import {
  collectObservation,
  SHADOW_APPEND,
  SHADOW_BUCKET_LIMIT,
} from "~/server/search-shadow-collector";

export const maxDuration = 5;
let redis: Redis | undefined;
export async function POST(request: Request) {
  return collectObservation(request, {
    start: browserShadowSchedule,
    now: Date.now,
    origin: new URL(env.NEXT_PUBLIC_APP_URL).origin,
    record: async ({ bucket, expiry, entry }) => {
      redis ??= new Redis({
        url: env.UPSTASH_REDIS_REST_URL,
        token: env.UPSTASH_REDIS_REST_TOKEN,
        retry: { retries: 0 },
      });
      const stored = await redis.eval(
        SHADOW_APPEND,
        [bucket + ":records", bucket + ":counts"],
        [
          entry.kind === "batch" ? entry.value : "",
          entry.kind,
          SHADOW_BUCKET_LIMIT,
          expiry,
        ],
      );
      return stored === 1;
    },
  });
}
