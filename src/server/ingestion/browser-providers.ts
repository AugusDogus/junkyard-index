// Data-only provider choices. Never import provider implementations here.

/** Opens the URG tenants whose `transport` is "boat", all of them behind a
 * Cloudflare check: the Kernel yard reader, or the Boat machine it replaced on
 * December 30, 2026. */
export type UrgiisChallengeReader = "kernel" | "boat";

/** The one reader in use; the other is never built. To fall back, change this
 * line and deploy (docs/runbooks/kernel-yard-reader.md). */
export const URGIIS_CHALLENGE_READER: UrgiisChallengeReader = "kernel";

/** The remote browser service that opens a source's sessions. Each has its
 * own account, session lease group and concurrency limit. */
export type BrowserProvider = "hyperbrowser" | "kernel";

/** Sources that open one remote browser per chunk and choose its provider as
 * a whole: through a `DocumentTransport` page, or, for Vander Haags and U Pull
 * It Davie, a page their own session module drives over CDP, or, for U Pull R
 * Parts, the Turnstile minter's tabs. */
export type BrowserSource =
  | "bigd"
  | "northwest"
  | "vanderhaags"
  | "upullitdavie"
  | "upullrparts"
  | "six03"
  | "citymotors"
  | "michigantruck"
  | "allied"
  | "urgiis";

/**
 * Which provider opens each source's browsers. Moving a source is this one
 * line: the lease, key and capacity refusal follow the provider, and cursors
 * do not depend on it. Kernel is the long-term provider; Michigan Truck
 * reads through the residential proxy and opens Hyperbrowser only without it. See
 * docs/runbooks/browser-providers.md before moving one.
 */
export const BROWSER_PROVIDERS: Readonly<
  Record<BrowserSource, BrowserProvider>
> = {
  bigd: "kernel",
  northwest: "kernel",
  vanderhaags: "kernel",
  upullitdavie: "kernel",
  // Kernel browsers are metered against U Pull R Parts' daily and monthly
  // Kernel caps (KERNEL_DAILY_BUDGET_USD in kernel-usage.ts); on Hyperbrowser
  // they would mint without them.
  upullrparts: "kernel",
  // 603 and City Motors are metered against their own Kernel caps too.
  six03: "kernel",
  citymotors: "kernel",
  michigantruck: "hyperbrowser",
  // Cloudflare refuses Allied's native requests from Vercel (December 8,
  // 2026); metered against Allied's own Kernel caps.
  allied: "kernel",
  // URG tenants whose `transport` is "browser" (urgiis-configuration.ts):
  // Cloudflare challenges Ace's native requests from Vercel (December 8,
  // 2026). Metered against URG's own Kernel caps.
  urgiis: "kernel",
};
