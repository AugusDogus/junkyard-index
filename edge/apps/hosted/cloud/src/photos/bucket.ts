import { siteR2Bucket } from "../infrastructure/site-bucket-policy.ts";

export const MIRRORED_PHOTO_R2_PREFIX = "mirrored-photos/";
export const MIRRORED_PHOTO_RETENTION_SECONDS = 60 * 60 * 24 * 150;

export const DONOR_PHOTOS_LIFECYCLE_RULES = [
  {
    id: "expire-mirrored-crawler-photos",
    prefix: MIRRORED_PHOTO_R2_PREFIX,
    deleteObjectsTransition: {
      condition: { type: "Age" as const, maxAge: MIRRORED_PHOTO_RETENTION_SECONDS },
    },
  },
];

// Only `mirrored-photos/` expires (after 150 days). Permanent `donor-photos/`
// (bounty proofs, yard-os uploads, and legacy preserved photos) stay outside
// every age-expiry prefix so they are never deleted.
// Preview (`pr-<number>`) buckets opt out of retention and enable forceDestroy so
// closing a PR empties and removes them cleanly.
export const donorPhotos = siteR2Bucket("DonorPhotos", {
  lifecycleRules: DONOR_PHOTOS_LIFECYCLE_RULES,
});
