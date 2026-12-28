import * as Command from "alchemy/Command";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Output from "alchemy/Output";
import { retain } from "alchemy/RemovalPolicy";
import { Config, Effect } from "effect";

import { marketingSite } from "./alchemy.site.ts";
import {
  SITE_CATALOG_CACHE_PREFIX,
  SITE_CATALOG_CACHE_RETENTION_SECONDS,
} from "./src/site-catalog-cache.ts";

export const dashboardAssets = Cloudflare.R2.Bucket("DashboardAssets", {
  lifecycleRules: [
    {
      id: "expire-site-catalog-cache",
      prefix: SITE_CATALOG_CACHE_PREFIX,
      deleteObjectsTransition: {
        condition: { type: "Age" as const, maxAge: SITE_CATALOG_CACHE_RETENTION_SECONDS },
      },
    },
  ],
}).pipe(retain());

export const dashboardSite = Effect.gen(function* () {
  const bucket = yield* dashboardAssets;
  const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;
  const site = yield* marketingSite(accountId, bucket.bucketName);

  const publication = yield* Command.Exec("DashboardAssetPublication", {
    command: "bun run publish:dashboard-assets",
    env: {
      DASHBOARD_SITE_DIRECTORY: site.outdir,
      DASHBOARD_RETAINED_SITES: yield* Config.String("DASHBOARD_RETAINED_SITES").pipe(
        Config.withDefault("[]"),
      ),
      DASHBOARD_SITE_HASH: site.hash.output,
      DASHBOARD_R2_ACCOUNT: accountId,
      DASHBOARD_R2_BUCKET: bucket.bucketName,
    },
    memo: {
      include: [
        "scripts/publish-dashboard-assets.ts",
        "scripts/asset-publisher-session.ts",
        "src/infrastructure/dashboard-asset.ts",
        "src/infrastructure/publish-dashboard-asset.ts",
        "src/infrastructure/site-asset-release.ts",
      ],
    },
  });

  // Both Worker uploads must depend on verified publication, including a rollback.
  return {
    outdir: site.outdir,
    hash: Output.all(site.hash.output, publication.hash.input).pipe(Output.map(([hash]) => hash)),
  };
}).pipe(Effect.orDie);
