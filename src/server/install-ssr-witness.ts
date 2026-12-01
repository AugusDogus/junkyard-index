import { after } from "next/server";
import { Redis } from "@upstash/redis";
import { env } from "~/env";
import { installServerSearchWitness } from "~/lib/server-search-witness";
import {
  SHADOW_DURATION,
  SHADOW_RETENTION,
  type ShadowSchedule,
} from "~/lib/search-shadow-window";
import { SHADOW_APPEND, SHADOW_BUCKET_LIMIT } from "./search-shadow-collector";
import { createSsrWitness } from "./search-ssr-witness";

export function installSsrWitness(start: ShadowSchedule) {
  const parentKey = env.ALGOLIA_SEARCH_PARENT_API_KEY;
  if (!parentKey) return;
  let redis: Redis | undefined;
  installServerSearchWitness(
    createSsrWitness({
      start,
      now: Date.now,
      after,
      appId: env.NEXT_PUBLIC_ALGOLIA_APP_ID,
      serverKey: env.ALGOLIA_SEARCH_API_KEY,
      parentKey,
      store: async (window, sentAt, receipt) => {
        const hour = Math.floor((sentAt - window) / 3_600_000);
        const prefix =
          "junkyard-index:rewrite:server-search:v1:{" +
          window +
          ":" +
          hour +
          "}";
        redis ??= new Redis({
          url: env.UPSTASH_REDIS_REST_URL,
          token: env.UPSTASH_REDIS_REST_TOKEN,
          retry: { retries: 0 },
        });
        await redis.eval(
          SHADOW_APPEND,
          [prefix + ":records", prefix + ":counts"],
          [
            receipt,
            "batch",
            SHADOW_BUCKET_LIMIT,
            window + SHADOW_DURATION + SHADOW_RETENTION,
          ],
        );
      },
    }),
  );
}
