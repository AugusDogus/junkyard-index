import * as Cloudflare from "alchemy/Cloudflare";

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
];

// Terminal checkpoint states (`terminal-checkpoint-state/v1/`) and terminal
// cursors (`terminal-cursor/v1/`) stay outside every age-expiry prefix so
// multi-day baselines never expire.
export const handoffSnapshots = Cloudflare.R2.Bucket("HandoffSnapshots", {
  lifecycleRules: HANDOFF_SNAPSHOTS_LIFECYCLE_RULES,
});
