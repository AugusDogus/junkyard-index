import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { connectRequestDatabase } from "./database.ts";

const owner = { stage: "parallel" };

export const hollanderReceipts = Effect.gen(function* () {
  const bucket = yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", owner);

  return yield* Cloudflare.R2.ReadWriteBucket(bucket);
}).pipe(Effect.provide(Cloudflare.R2.ReadWriteBucketBinding));

export const hollanderDatabase = Cloudflare.Hyperdrive.Connection.ref(
  "DatabaseConnection",
  owner,
).pipe(Effect.flatMap(connectRequestDatabase));
