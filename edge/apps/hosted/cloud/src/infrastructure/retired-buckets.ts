import * as Cloudflare from "alchemy/Cloudflare";
import { retain } from "alchemy/RemovalPolicy";

// Crawl evidence from the side-by-side rewrite. No Worker reads or writes these buckets.
// They stay declared, and retained, so removing their Workers cannot delete the stored files.
export const crawlReceipts = Cloudflare.R2.Bucket("CrawlReceipts", {}).pipe(retain());
export const crawlReports = Cloudflare.R2.Bucket("CrawlReports", {}).pipe(retain());
