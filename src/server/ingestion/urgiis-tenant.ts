import type { Yard } from "~/lib/yard";
import {
  URGIIS_CHALLENGE_READER,
  type UrgiisChallengeReader,
} from "./browser-providers";
import type { UrgiisSite } from "./urgiis-schema";
export type UrgiisYard = Omit<
  Yard,
  "source" | "lat" | "lng" | "address" | "postalCode" | "websiteUrl"
> & {
  source: "urgiis";
  address: string;
  postalCode: string;
  websiteUrl: string;
  lat: number;
  lng: number;
};
export interface UrgiisTenant extends UrgiisSite {
  code: string;
  makesPath: string;
  arrivalsPath: string | null;
  ownerPath: string;
  ownerClaims: readonly string[];
  cookie: string | null;
  userAgent?: "firefox";
  /**
   * "proxy": pages are read natively through the opt-in residential HTTP proxy
   * (`INGESTION_PROXY_URL`, falling back to metered browser sessions when
   * unset), for a tenant whose Cloudflare refuses datacenter IPs without a JS
   * challenge.
   * "browser": pages are read through the source's metered browser sessions
   * (`urgiisPageReader`), for a tenant whose Cloudflare requires a full browser.
   * "boat": pages are read through the reader in `URGIIS_CHALLENGE_READER`
   * (`urgiisChallengeReader`), for a tenant whose Cloudflare check only a
   * stealth browser passes. The Boat machine was the first such reader.
   * It decides how pages are sent, not what is read, so it is not part of the
   * tenant's qualification.
   */
  transport?: "browser" | "proxy" | "boat";
  /** Qualified model requests use raw &, while donor links publish and__. */
  modelEncoding?: "literal-ampersand";
  pacingMs: number;
  requestTimeoutMs: number;
  minimumInventory: number;
  photoCodes: readonly string[];
  skipBlankVin: boolean;
  placeholderStocks: readonly string[];
  yard: UrgiisYard;
  attribution:
    | { kind: "site" }
    | { kind: "photo" }
    | {
        kind: "seller";
        additionalYards: readonly UrgiisYard[];
        sellerYards: Readonly<Record<string, string>>;
        minimumByYard: Readonly<Record<string, number>>;
      };
}
/** Non-challenged tenants one run crawls at once, each on its own origin and
 * pacing. The Boat reader keeps this many yards open (`MAX_YARDS` in its server). */
export const URGIIS_ACTIVE_TENANTS = 3;
/** Maximum active tenants accepted when reading a checkpoint, regardless of
 * whether Kernel or Boat mode is configured, so deploying or rolling back
 * mid-run never discards saved progress. */
export const URGIIS_MAX_CHECKPOINT_ACTIVE_TENANTS = 8;
/** Challenged tenants read side by side in one browser for the given reader.
 * Kernel supports eight named tabs in one billed browser; running all eight
 * keeps steady-state (~30-34 min, $0.24-$0.27/night) and catch-up (~45-48 min,
 * $0.36-$0.39/night) within budget, whereas six adds a 2-yard chunk tail plus
 * Stroud rotation delay (~39 min / $0.31 steady, ~58 min / $0.46 catch-up). */
export const urgiisActiveBoatTenants = (
  reader: UrgiisChallengeReader = URGIIS_CHALLENGE_READER,
): number => (reader === "kernel" ? 8 : URGIIS_ACTIVE_TENANTS);
export const URGIIS_ACTIVE_BOAT_TENANTS = urgiisActiveBoatTenants(
  URGIIS_CHALLENGE_READER,
);
export const URGIIS_MAX_ACTIVE_TENANTS = Math.max(
  URGIIS_ACTIVE_TENANTS,
  URGIIS_ACTIVE_BOAT_TENANTS,
);
const UTC_DAY_MS = 86_400_000;
/** A challenged tenant last accepted longer than this before a run started
 * missed at least one nightly crawl. */
export const URGIIS_STALE_BOAT_MS = 36 * 3_600_000;

/** Rotates only `transport === "boat"` tenants deterministically by UTC day
 * (`startedAt`), leaving every non-Boat tenant in its exact slot. When
 * `startedAt` is null or omitted (or fewer than 2 Boat tenants exist), returns
 * the input order unchanged. */
function scheduleOrder<
  Tenant extends { readonly code: string; readonly transport?: string },
>(tenants: readonly Tenant[], startedAt?: number | null): readonly Tenant[] {
  if (startedAt === undefined || startedAt === null) return tenants;
  const boatIndices: number[] = [];
  for (let i = 0; i < tenants.length; i++) {
    if (tenants[i]?.transport === "boat") boatIndices.push(i);
  }
  const boatCount = boatIndices.length;
  if (boatCount <= 1) return tenants;
  const utcDay = Math.floor(startedAt / UTC_DAY_MS);
  const offset = ((utcDay % boatCount) + boatCount) % boatCount;
  if (offset === 0) return tenants;
  const rotated = [...tenants];
  for (let i = 0; i < boatCount; i++) {
    const targetIdx = boatIndices[i];
    const sourceIdx = boatIndices[(i + offset) % boatCount];
    if (targetIdx !== undefined && sourceIdx !== undefined) {
      const source = tenants[sourceIdx];
      if (source !== undefined) rotated[targetIdx] = source;
    }
  }
  return rotated;
}

export const UrgiisTenant = {
  scheduleOrder,
  /** The tenants a run reads next: the first unfinished ones in scheduled
   * order. When `startedAt` is provided, Boat tenants rotate daily so two
   * challenged Boat yards do not permanently occupy slots 1 and 2. Non-Boat
   * yards finish ahead of Boat yards only while at least one unfinished
   * non-Boat yard is runnable now (not in `cooling`), so a billed browser is
   * never opened at partial utilization beside active HTTP yards while a
   * cooling-down HTTP yard never stalls Boat yards. */
  active<Tenant extends { readonly code: string; readonly transport?: string }>(
    tenants: readonly Tenant[],
    done: readonly string[],
    startedAt?: number | null,
    cooling: readonly string[] = [],
    boatLimit = URGIIS_ACTIVE_BOAT_TENANTS,
  ): Tenant[] {
    const unfinished = scheduleOrder(tenants, startedAt).filter(
      (tenant) => !done.includes(tenant.code),
    );
    const runnable =
      cooling.length > 0
        ? unfinished.filter((tenant) => !cooling.includes(tenant.code))
        : unfinished;
    const source = runnable.length > 0 ? runnable : unfinished;
    const first = source[0];
    if (!first) return [];
    const wantBoat = first.transport === "boat";
    const limit = wantBoat ? boatLimit : URGIIS_ACTIVE_TENANTS;
    const batch: Tenant[] = [];
    for (const tenant of source) {
      if ((tenant.transport === "boat") !== wantBoat) break;
      batch.push(tenant);
      if (batch.length >= limit) break;
    }
    return batch;
  },
  /** The challenged tenants that missed a nightly crawl before the run that
   * started at `startedAt`, oldest first, or never accepted before that. Those
   * the run already accepted are left out. None when every other challenged
   * tenant is stale too: then there is nothing to go ahead of, and the daily
   * rotation decides. */
  staleBoats<
    Tenant extends { readonly code: string; readonly transport?: string },
  >(
    tenants: readonly Tenant[],
    acceptedAt: ReadonlyMap<string, number>,
    startedAt: number | null,
  ): Tenant[] {
    if (startedAt === null) return [];
    const last = (tenant: Tenant) => acceptedAt.get(tenant.code) ?? 0;
    const boats = tenants.filter(
      (tenant) => tenant.transport === "boat" && last(tenant) < startedAt,
    );
    const stale = boats.filter(
      (tenant) => startedAt - last(tenant) > URGIIS_STALE_BOAT_MS,
    );
    return stale.length === boats.length
      ? []
      : stale.sort((a, b) => last(a) - last(b));
  },
  /** The tenant's qualification, which checkpoints and the accepted census
   * are bound to: everything but `transport`, so moving a tenant to browser
   * reads keeps its census instead of forcing a cold census of every tenant
   * (about 43 hours, November 2026). */
  qualification(tenant: UrgiisTenant): Omit<UrgiisTenant, "transport"> {
    const { transport: _transport, ...qualification } = tenant;
    void _transport;
    return qualification;
  },
  yards(tenant: UrgiisTenant): readonly UrgiisYard[] {
    return tenant.attribution.kind !== "seller"
      ? [tenant.yard]
      : [tenant.yard, ...tenant.attribution.additionalYards];
  },
  yardForSeller(
    tenant: UrgiisTenant,
    seller: string | null,
  ): UrgiisYard | null {
    if (tenant.attribution.kind !== "seller") return tenant.yard;
    const code =
      seller === null ? undefined : tenant.attribution.sellerYards[seller];
    return UrgiisTenant.yards(tenant).find((y) => y.code === code) ?? null;
  },
} as const;
