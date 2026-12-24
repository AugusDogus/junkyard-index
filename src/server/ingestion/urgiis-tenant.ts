import type { Yard } from "~/lib/yard";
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
   * "boat": pages are read through the camoucat service on a Boat machine
   * (`boatReader`), for a tenant whose Cloudflare challenge only a stealth
   * browser passes.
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
/** Tenants one run crawls at once, each on its own origin and pacing. The Boat
 * reader keeps this many yards open (`MAX_YARDS` in its server). */
export const URGIIS_ACTIVE_TENANTS = 3;
export const UrgiisTenant = {
  /** The tenants a run reads next: the first unfinished ones in list order.
   * One that finishes is replaced by the next, so a started tenant stays
   * active until it finishes. */
  active<Tenant extends { readonly code: string }>(
    tenants: readonly Tenant[],
    done: readonly string[],
  ): Tenant[] {
    return tenants
      .filter((tenant) => !done.includes(tenant.code))
      .slice(0, URGIIS_ACTIVE_TENANTS);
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
