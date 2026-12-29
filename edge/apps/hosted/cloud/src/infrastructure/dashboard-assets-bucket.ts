import { siteR2Bucket } from "./site-bucket-policy.ts";

// Nothing writes `page-cache/v1/` any more. The rule stays until its last objects expire.
const PAGE_CACHE_PREFIX = "page-cache/v1/";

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

// Site assets live under `v1/_astro/` and `v1/assets/`, and yard pages read `yard-snapshots/`.
// Neither may expire by age: a yard that stops publishing keeps its last snapshot.
// Preview (`pr-<number>`) buckets opt out of retention and enable forceDestroy so
// closing a PR empties and removes them cleanly.
export const dashboardAssets = siteR2Bucket("DashboardAssets", {
  lifecycleRules: DASHBOARD_ASSETS_LIFECYCLE_RULES,
});
