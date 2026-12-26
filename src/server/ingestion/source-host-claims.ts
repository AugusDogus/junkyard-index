import {
  HEAVYTRUCKPARTS_SHARED_BACKEND,
  VINPLUS_SHARED_BACKEND,
} from "@junkyard-index/inventory/shared-upstream-servers";
import type { DurableSourceCursor } from "./durable-cursor";
import type { DurableIngestionSource } from "./durable-source";
import { heavyTruckPartsHostPolicy } from "./heavytruckparts-host-slot";
import { HostClaims, type HostPlace } from "./host-claims";
import type { ProviderLeasePolicy } from "./provider-host-slot";
import {
  VINPLUS_HOST_POLICY,
  sharedProviderHostPolicy,
} from "./shared-provider-host";
import { ALLIED_ORIGIN } from "./allied-html";
import { ALLN1_ORIGIN, GRANDPAJOHNS_TENANT } from "./alln1-yard-metadata";
import { APLUS_ORIGIN } from "./aplus-yard-metadata";
import { AVIATION_ORIGIN } from "./aviation-yard-metadata";
import { CALTON_ORIGIN } from "./calton-html";
import { CENTRAL_ORIGIN } from "./central-yard-metadata";
import { CHAZ_ORIGIN } from "./chaz-yard-metadata";
import { DENTON_ORIGIN } from "./denton-html";
import { JIMSIMPORT_ORIGIN } from "./jimsimport-yard-metadata";
import { MIDWAY_ORIGIN } from "./midway-yard-metadata";
import { NORTHWEST_ORIGIN } from "./northwest-html";
import { OEM_ORIGIN } from "./oem-html";
import { PICKAPARTVA_ORIGIN } from "./pickapartva-yard-metadata";
import { PRATT_ORIGIN } from "./pratt-html";
import { SCOTTS_ORIGIN } from "./scotts-yard-metadata";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import { URGIIS_ACTIVE_TENANTS, UrgiisTenant } from "./urgiis-tenant";

/** Every URG origin a source sends shared host turns to, in crawl order. */
const URG_ORIGINS: Partial<Record<DurableIngestionSource, readonly string[]>> =
  {
    allied: [ALLIED_ORIGIN],
    alln1: [ALLN1_ORIGIN],
    aplus: [APLUS_ORIGIN],
    aviation: [AVIATION_ORIGIN],
    calton: [CALTON_ORIGIN],
    central: [CENTRAL_ORIGIN],
    chaz: [CHAZ_ORIGIN],
    denton: [DENTON_ORIGIN],
    grandpajohns: [GRANDPAJOHNS_TENANT.origin],
    jimsimport: [JIMSIMPORT_ORIGIN],
    midway: [MIDWAY_ORIGIN],
    northwest: [NORTHWEST_ORIGIN],
    oem: [OEM_ORIGIN],
    pickapartva: [PICKAPARTVA_ORIGIN],
    pratt: [PRATT_ORIGIN],
    scotts: [SCOTTS_ORIGIN],
    urgiis: URGIIS_TENANTS.map((tenant) => tenant.origin),
  };

/** Sources whose every request takes a VinPlus or Heavy Truck Parts slot. */
const HOST_POLICIES = new Map<
  DurableIngestionSource,
  readonly ProviderLeasePolicy[]
>([
  ...VINPLUS_SHARED_BACKEND.sources.map(
    (
      source,
    ): readonly [DurableIngestionSource, readonly ProviderLeasePolicy[]] => [
      source,
      [VINPLUS_HOST_POLICY],
    ],
  ),
  ...HEAVYTRUCKPARTS_SHARED_BACKEND.sources.map(
    (
      source,
    ): readonly [DurableIngestionSource, readonly ProviderLeasePolicy[]] => [
      source,
      [heavyTruckPartsHostPolicy],
    ],
  ),
]);

/** Claims for the lanes of `policies`, with a place in each group for each of
 * its lanes that `atOnce` requests can use together. */
function claimsOf(
  policies: readonly ProviderLeasePolicy[],
  atOnce: number,
): HostClaims {
  const lanes = [...new Set(policies.map((policy) => policy.key))];
  const places = new Map<string, HostPlace>();
  for (const { group } of policies)
    if (group) {
      const count = Math.min(
        atOnce,
        new Set(
          policies.filter((p) => p.group?.key === group.key).map((p) => p.key),
        ).size,
      );
      places.set(group.key, {
        group: group.key,
        capacity: group.activeLanes,
        ...(count > 1 ? { count } : {}),
      });
    }
  return { lanes, places: [...places.values()] };
}

function claimsOfOrigins(
  source: DurableIngestionSource,
  origins: readonly string[],
): HostClaims {
  return claimsOf(
    [
      ...origins.flatMap((origin) => sharedProviderHostPolicy(origin) ?? []),
      ...(HOST_POLICIES.get(source) ?? []),
    ],
    source === "urgiis" ? URGIIS_ACTIVE_TENANTS : 1,
  );
}

export const SourceHostClaims = {
  /**
   * Every shared host `source` may fetch from over a run (see `HostClaims`).
   * A source crawls its lanes one request at a time, so it takes one place
   * in a group however many of the group's lanes it crawls. URG IIS crawls
   * `URGIIS_ACTIVE_TENANTS` tenants at once and takes a place for each lane.
   * Browser sources claim no place: they sleep through most of a run with no
   * browser open, and the provider's refusal past its concurrent limit defers
   * a chunk (`KernelSessions.capacityDeferral`).
   */
  of(source: DurableIngestionSource): HostClaims {
    return claimsOfOrigins(source, URG_ORIGINS[source] ?? []);
  },

  /**
   * What a run of `source` needs for its next chunk. URG IIS claims only its
   * active tenants, given the codes in `tenantsDone`, and hands its claims back
   * to the pass before a tenant on another lane. Other sources ignore
   * `tenantsDone`.
   */
  next(
    source: DurableIngestionSource,
    tenantsDone: readonly string[],
  ): HostClaims {
    return source === "urgiis"
      ? claimsOfOrigins(
          source,
          UrgiisTenant.active(URGIIS_TENANTS, tenantsDone).map((t) => t.origin),
        )
      : SourceHostClaims.of(source);
  },

  /**
   * What a fetching run that this pass did not admit may occupy. Its
   * workflow may be on a deployment that crawls every unfinished URG IIS
   * tenant without handing claims back, so it holds them all.
   */
  held(
    source: DurableIngestionSource,
    tenantsDone: readonly string[],
  ): HostClaims {
    return source === "urgiis"
      ? claimsOfOrigins(
          source,
          URGIIS_TENANTS.filter((t) => !tenantsDone.includes(t.code)).map(
            (t) => t.origin,
          ),
        )
      : SourceHostClaims.of(source);
  },

  /** What the chunk that reads from `cursor` needs. */
  ofCursor(cursor: DurableSourceCursor): HostClaims {
    return SourceHostClaims.next(
      cursor.source,
      SourceHostClaims.tenantsDone(cursor),
    );
  },

  /** Codes of the URG IIS tenants `cursor` has finished; none for every other
   * source. */
  tenantsDone(cursor: DurableSourceCursor): string[] {
    return cursor.source === "urgiis"
      ? cursor.completed.map((done) => done.code)
      : [];
  },

  /**
   * What a run that the pass admitted for `admitted` must hand back to the
   * pass for, once a chunk (fetched, or a stored checkpoint a restarted
   * workflow replayed) left it with `tenantsDone` finished tenants: the
   * claims of its next chunk, when `admitted` does not cover them. Null
   * when it may go on.
   */
  handBack(
    source: DurableIngestionSource,
    admitted: HostClaims,
    tenantsDone: readonly string[],
  ): HostClaims | null {
    const next = SourceHostClaims.next(source, tenantsDone);
    return HostClaims.covers(admitted, next) ? null : next;
  },
} as const;
