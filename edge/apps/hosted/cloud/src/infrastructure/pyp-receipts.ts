import * as Cloudflare from "alchemy/Cloudflare";

export const pypReceipts = Cloudflare.R2.Bucket.ref("CrawlReceipts", {
  stack: "junkyard-index-rewrite",
  stage: "parallel",
});
