import * as Cloudflare from "alchemy/Cloudflare";
import { retain } from "alchemy/RemovalPolicy";

// Nothing writes `page-cache/v1/` any more. The rule stays until its last objects expire.
const PAGE_CACHE_PREFIX = "page-cache/v1/";

const PAGE_CACHE_RETENTION_SECONDS = 60 * 60 * 24 * 7;

const DASHBOARD_ASSETS_LIFECYCLE_RULES = [
  {
    id: "expire-page-cache",
    prefix: PAGE_CACHE_PREFIX,
    deleteObjectsTransition: {
      condition: { type: "Age" as const, maxAge: PAGE_CACHE_RETENTION_SECONDS },
    },
  },
];

// Site assets live under `v1/_astro/` and `v1/assets/`, and yard pages read `yard-snapshots/`.
// Neither may expire by age: a yard that stops publishing keeps its last snapshot.
export const dashboardAssets = Cloudflare.R2.Bucket("DashboardAssets", {
  lifecycleRules: DASHBOARD_ASSETS_LIFECYCLE_RULES,
}).pipe(retain());
