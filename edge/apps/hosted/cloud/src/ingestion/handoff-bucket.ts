import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { resolveIngestionStage, type IngestionStageConfig } from "./stage-isolation.ts";

const PROGRESS_CHECKPOINT_RETENTION_SECONDS = 60 * 60 * 24 * 7;
const STAGING_CLEANUP_ARCHIVE_RETENTION_SECONDS = 60 * 60 * 24 * 30;

export const HANDOFF_SNAPSHOTS_LIFECYCLE_RULES = [
  {
    id: "expire-progress-checkpoints",
    prefix: "progress/v2/",
    deleteObjectsTransition: {
      condition: { type: "Age" as const, maxAge: PROGRESS_CHECKPOINT_RETENTION_SECONDS },
    },
  },
  {
    id: "expire-checkpoint-states",
    prefix: "checkpoint-state/v1/",
    deleteObjectsTransition: {
      condition: { type: "Age" as const, maxAge: PROGRESS_CHECKPOINT_RETENTION_SECONDS },
    },
  },
  {
    id: "expire-engine-parts",
    prefix: "engine-parts/",
    deleteObjectsTransition: {
      condition: { type: "Age" as const, maxAge: PROGRESS_CHECKPOINT_RETENTION_SECONDS },
    },
  },
  {
    id: "expire-rehearsals",
    prefix: "rehearsals/",
    deleteObjectsTransition: {
      condition: { type: "Age" as const, maxAge: PROGRESS_CHECKPOINT_RETENTION_SECONDS },
    },
  },
  {
    id: "expire-recordings",
    prefix: "recordings/v1/",
    deleteObjectsTransition: {
      condition: { type: "Age" as const, maxAge: PROGRESS_CHECKPOINT_RETENTION_SECONDS },
    },
  },
  {
    id: "expire-staging-cleanup-archives",
    prefix: "staging-cleanup-archive/v1/",
    deleteObjectsTransition: {
      condition: { type: "Age" as const, maxAge: STAGING_CLEANUP_ARCHIVE_RETENTION_SECONDS },
    },
  },
  {
    id: "expire-systemic-outage-alerts",
    prefix: "alerts/systemic-outage/v1/",
    deleteObjectsTransition: {
      condition: { type: "Age" as const, maxAge: PROGRESS_CHECKPOINT_RETENTION_SECONDS },
    },
  },
];

export function handoffSnapshotsBucketProps(
  stageConfig: IngestionStageConfig,
): Cloudflare.R2.BucketProps {
  return {
    ...(stageConfig.handoffBucketName !== undefined
      ? { name: stageConfig.handoffBucketName }
      : undefined),
    ...(stageConfig.kind === "preview" ? { forceDestroy: true } : undefined),
    lifecycleRules: HANDOFF_SNAPSHOTS_LIFECYCLE_RULES,
  };
}

// Terminal checkpoint states (`terminal-checkpoint-state/v1/`) and terminal
// cursors (`terminal-cursor/v1/`) stay outside every age-expiry prefix so
// multi-day baselines never expire.
export const handoffSnapshots = Effect.gen(function* () {
  if (globalThis.__ALCHEMY_RUNTIME__) {
    return yield* Cloudflare.R2.Bucket.ref("HandoffSnapshots");
  }

  const stageConfig = yield* resolveIngestionStage.pipe(Effect.orDie);

  return yield* Cloudflare.R2.Bucket("HandoffSnapshots", handoffSnapshotsBucketProps(stageConfig));
});
