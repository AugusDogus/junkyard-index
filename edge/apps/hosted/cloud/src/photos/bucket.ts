import * as Cloudflare from "alchemy/Cloudflare";
import { retain } from "alchemy/RemovalPolicy";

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
export const donorPhotos = Cloudflare.R2.Bucket("DonorPhotos", {
  lifecycleRules: DONOR_PHOTOS_LIFECYCLE_RULES,
}).pipe(retain());
