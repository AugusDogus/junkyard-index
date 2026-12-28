import * as Cloudflare from "alchemy/Cloudflare";
import { retain } from "alchemy/RemovalPolicy";
import { PAGE_CACHE_PREFIX } from "./published-snapshot-cache.ts";

const PAGE_CACHE_RETENTION_SECONDS = 60 * 60 * 24 * 7;

export const DASHBOARD_ASSETS_LIFECYCLE_RULES = [
  {
    id: "expire-page-cache",
    prefix: PAGE_CACHE_PREFIX,
    deleteObjectsTransition: {
      condition: { type: "Age" as const, maxAge: PAGE_CACHE_RETENTION_SECONDS },
    },
  },
];

// Retained site assets live under `v1/_astro/` and `v1/assets/`, outside `page-cache/v1/`.
export const dashboardAssets = Cloudflare.R2.Bucket("DashboardAssets", {
  lifecycleRules: DASHBOARD_ASSETS_LIFECYCLE_RULES,
}).pipe(retain());
