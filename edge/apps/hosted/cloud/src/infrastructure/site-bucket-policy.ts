import * as Cloudflare from "alchemy/Cloudflare";
import { retain } from "alchemy/RemovalPolicy";
import { StackContext } from "alchemy/StackContext";
import { Effect } from "effect";

const PREVIEW_STAGE_RE = /^pr-\d+$/u;

export const isPreviewStage = (stage: string): boolean => PREVIEW_STAGE_RE.test(stage);

export function siteBucketRemovalRetain(stage: string): boolean {
  return !isPreviewStage(stage);
}

export function siteBucketProps(
  stage: string,
  baseProps: Omit<Cloudflare.R2.BucketProps, "forceDestroy">,
): Cloudflare.R2.BucketProps {
  return {
    ...baseProps,
    ...(isPreviewStage(stage) ? { forceDestroy: true } : undefined),
  };
}

export function siteR2Bucket(
  id: string,
  baseProps: Omit<Cloudflare.R2.BucketProps, "forceDestroy">,
) {
  return Effect.gen(function* () {
    const { stage } = yield* StackContext;
    const retained = siteBucketRemovalRetain(stage);

    return yield* Cloudflare.R2.Bucket(id, siteBucketProps(stage, baseProps)).pipe(
      retain(retained),
    );
  });
}
