import { describe, expect, test } from "bun:test";
import * as Cloudflare from "alchemy/Cloudflare";
import type { Stack } from "alchemy/Stack";
import { StackContext } from "alchemy/StackContext";
import { Effect } from "effect";
import { DASHBOARD_ASSETS_LIFECYCLE_RULES, dashboardAssets } from "./dashboard-assets-bucket.ts";
import { crawlReceipts, crawlReports } from "./retired-buckets.ts";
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

  test("retired crawl buckets remain retained even if evaluated under a preview stage", async () => {
    const receipts = await evaluateBucket(crawlReceipts, "pr-1335");
    const reports = await evaluateBucket(crawlReports, "pr-1335");

    expect(receipts.removalPolicy).toBe("retain");
    expect(receipts.props).toEqual({});
    expect(reports.removalPolicy).toBe("retain");
    expect(reports.props).toEqual({});
  });
});
