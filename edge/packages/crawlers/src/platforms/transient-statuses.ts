/** Cloudflare's answers for an origin it could not reach in time. */
export const CLOUDFLARE_ORIGIN_STATUSES = [520, 521, 522, 523, 524] as const;

/** Statuses that say the origin failed this once: retried, then postponed. */
export const TRANSIENT_ORIGIN_STATUSES = [
  500,
  502,
  503,
  504,
  ...CLOUDFLARE_ORIGIN_STATUSES,
] as const;
