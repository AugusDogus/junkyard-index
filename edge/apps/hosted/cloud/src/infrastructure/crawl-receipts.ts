import * as Cloudflare from "alchemy/Cloudflare";

export const crawlReceipts = Cloudflare.R2.Bucket("CrawlReceipts", {});
