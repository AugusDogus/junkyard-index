/** Cloudflare's answers for an origin it could not reach in time. */
export const CLOUDFLARE_ORIGIN_STATUSES = [520, 521, 522, 523, 524] as const;

/** Statuses that say the origin failed this once. */
export const TRANSIENT_ORIGIN_STATUSES = [
  500,
  502,
  503,
  504,
  ...CLOUDFLARE_ORIGIN_STATUSES,
] as const;

export function isTransientOriginStatus(status: number): boolean {
  return TRANSIENT_ORIGIN_STATUSES.some((transient) => transient === status);
}

/**
 * For one request: whether `status` may be resent. HTTP 500 and 520-524 get one
 * resend, so a persistent one never runs through a long retry budget. Other
 * statuses are left to the caller's own budget.
 */
export function singleTransientResend(): (status: number) => boolean {
  let used = false;
  return (status) => {
    if (status !== 500 && !(status >= 520 && status <= 524)) return true;
    if (used) return false;
    used = true;
    return true;
  };
}
