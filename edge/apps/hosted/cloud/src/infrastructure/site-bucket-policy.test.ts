import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import * as Cloudflare from "alchemy/Cloudflare";
import type { Stack } from "alchemy/Stack";
import { StackContext } from "alchemy/StackContext";
import { Effect } from "effect";
import { parallelSite } from "../../alchemy.parallel.ts";
import { DASHBOARD_ASSETS_LIFECYCLE_RULES, dashboardAssets } from "./dashboard-assets-bucket.ts";
import { isPreviewStage, siteBucketProps, siteBucketRemovalRetain } from "./site-bucket-policy.ts";
import { DONOR_PHOTOS_LIFECYCLE_RULES, donorPhotos } from "../photos/bucket.ts";

const NON_PREVIEW_STAGES = [
  "production",
  "parallel",
  "staging",
  "preview",
  "",
  "pr-",
  "pr-abc",
  "PR-1335",
  "pr-1335-extra",
  "production-pr-1335",
] as const;

const PREVIEW_STAGES = ["pr-1", "pr-42", "pr-1335", "pr-9999"] as const;

function evaluateBucket(
  bucketEffect: Effect.Effect<Cloudflare.R2.Bucket, never, Cloudflare.Providers | Stack>,
  stage: string,
) {
  return Effect.runPromise(
    bucketEffect.pipe(
      Effect.map((bucket) => ({
        removalPolicy: bucket.RemovalPolicy,
        props: bucket.Props,
      })),
      Effect.provideService(Cloudflare.Providers, {
        kind: "ProviderCollection",
        get: () => undefined,
        providers: {},
      }),
      Effect.provideService(StackContext, {
        name: "junkyard-index-rewrite",
        stage,
        resources: {},
        bindings: {},
        actions: {},
      }),
    ),
  );
}

describe("site R2 bucket preview retention policy", () => {
  test("production and all non-pr-<number> stages fail closed to retain and never set forceDestroy", async () => {
    for (const stage of NON_PREVIEW_STAGES) {
      expect(isPreviewStage(stage)).toBe(false);
      expect(siteBucketRemovalRetain(stage)).toBe(true);

      const assetsProps = siteBucketProps(stage, {
        lifecycleRules: DASHBOARD_ASSETS_LIFECYCLE_RULES,
      });

      expect(assetsProps).toEqual({ lifecycleRules: DASHBOARD_ASSETS_LIFECYCLE_RULES });
      expect("forceDestroy" in assetsProps).toBe(false);

      const assetsBucket = await evaluateBucket(dashboardAssets, stage);

      expect(assetsBucket.removalPolicy).toBe("retain");
      expect(assetsBucket.props).toEqual({ lifecycleRules: DASHBOARD_ASSETS_LIFECYCLE_RULES });

      const photosBucket = await evaluateBucket(donorPhotos, stage);

      expect(photosBucket.removalPolicy).toBe("retain");
      expect(photosBucket.props).toEqual({ lifecycleRules: DONOR_PHOTOS_LIFECYCLE_RULES });
    }
  });

  test("pr-<number> preview stages set destroy removal policy and forceDestroy on both DashboardAssets and DonorPhotos", async () => {
    for (const stage of PREVIEW_STAGES) {
      expect(isPreviewStage(stage)).toBe(true);
      expect(siteBucketRemovalRetain(stage)).toBe(false);

      const assetsProps = siteBucketProps(stage, {
        lifecycleRules: DASHBOARD_ASSETS_LIFECYCLE_RULES,
      });

      expect(assetsProps).toEqual({
        lifecycleRules: DASHBOARD_ASSETS_LIFECYCLE_RULES,
        forceDestroy: true,
      });

      const assetsBucket = await evaluateBucket(dashboardAssets, stage);

      expect(assetsBucket.removalPolicy).toBe("destroy");
      expect(assetsBucket.props).toEqual({
        lifecycleRules: DASHBOARD_ASSETS_LIFECYCLE_RULES,
        forceDestroy: true,
      });

      const photosBucket = await evaluateBucket(donorPhotos, stage);

      expect(photosBucket.removalPolicy).toBe("destroy");
      expect(photosBucket.props).toEqual({
        lifecycleRules: DONOR_PHOTOS_LIFECYCLE_RULES,
        forceDestroy: true,
      });
    }
  });

  test("retired crawl buckets are removed and alchemy.parallel loads cleanly without declaring them", () => {
    expect(existsSync(new URL("./retired-buckets.ts", import.meta.url))).toBe(false);
    expect(Effect.isEffect(parallelSite)).toBe(true);

    const parallelSource = readFileSync(
      new URL("../../alchemy.parallel.ts", import.meta.url),
      "utf8",
    );

    expect(parallelSource).not.toContain("retired-buckets");
    expect(parallelSource).not.toContain("crawlReceipts");
    expect(parallelSource).not.toContain("crawlReports");
  });
});
