/**
 * Canonical registry of shared upstream servers across both the root ingestion
 * runtime (`src/server/ingestion/shared-provider-host.ts`, `source-host-claims.ts`)
 * and the Cloudflare scheduler (`edge/apps/hosted/cloud/src/ingestion/schedule.ts`).
 *
 * Kept dependency-free so both the root app (Effect v3) and the `edge/`
 * workspace (Effect v4) import the exact same definitions without drift.
 */

export type UrgSharedHost =
  | {
      readonly host: string;
      readonly source: string;
      readonly tenant?: string;
      readonly schedulerScope: "source";
    }
  | {
      readonly host: string;
      readonly source: string;
      readonly tenant: string;
      readonly schedulerScope: "host-lane-only";
      readonly hostLaneOnlyReason: string;
    };

export interface UrgSharedServer {
  readonly server: string;
  readonly maxConcurrentSources?: number;
  readonly hosts: readonly UrgSharedHost[];
}

export interface SharedApiBackend {
  readonly group: string;
  readonly host: string;
  readonly maxConcurrentSources?: number;
  readonly sources: readonly string[];
}

/**
 * URG hosts that share an origin server, keyed by server lane ID (`urg:<server>`).
 * Response times correlate within a server but not across them, and DNS resolves
 * each set to the same addresses. See docs/runbooks/provider-launch-readiness.md.
 */
export const URG_SHARED_SERVERS = [
  {
    // URG's own AWS load balancer (`x-urg-storage` header, six shared IPs).
    // All five standalone sources resolve to the exact same six AWS ALB
    // addresses. The mid-crawl HTTP 403s continued through Dec 22 with a
    // single lane and stopped when those sources moved to the residential
    // proxy (`6a7fef617`). Step 1 allows 2 concurrent standalone sources
    // (of the 2 -> 3 -> 5 rollout) while retaining shared-group refusal backoff.
    server: "aws",
    maxConcurrentSources: 2,
    hosts: [
      { host: "aviationauto.com", source: "aviation", schedulerScope: "source" },
      { host: "caltonautoparts.com", source: "calton", schedulerScope: "source" },
      { host: "centralautoliq.com", source: "central", schedulerScope: "source" },
      { host: "hondapartsused.com", source: "scotts", schedulerScope: "source" },
      { host: "jimsimport.com", source: "jimsimport", schedulerScope: "source" },
      {
        host: "tilghmansautoparts.com",
        source: "urgiis",
        tenant: "tilghmans",
        // Tilghman's resolves to URG's AWS ALB, so per-host pacing keeps it on
        // the `urg:aws` lane. Do not put multi-tenant `urgiis` (18 yards) into
        // the coarse `urg:aws` scheduler group: tilghmans routes through
        // `transport: "proxy"`, and blocking `urg:aws` for a full `urgiis` run
        // would stall all five standalone AWS sources (and conflict with
        // `urgiis`'s `urg:66.42.115.19` scheduler group shared with `pratt` via
        // lambert).
        schedulerScope: "host-lane-only",
        hostLaneOnlyReason:
          "Multi-tenant urgiis (18 yards) must not block urg:aws for a full run; tilghmans uses proxy transport.",
      },
    ],
  },
  {
    // Vultr 66.42.115.19 (Cloudways).
    server: "66.42.115.19",
    hosts: [
      { host: "lambertsalvage.com", source: "urgiis", tenant: "lambert", schedulerScope: "source" },
      { host: "prattsautosalvage.com", source: "pratt", schedulerScope: "source" },
    ],
  },
  {
    // Vultr 149.28.120.41, shared with Metro, which is not a source.
    // Single-source servers keep their per-host URG lane but emit no
    // multi-source scheduler conflict group until a second source shares them.
    server: "149.28.120.41",
    hosts: [{ host: "chazsauto.com", source: "chaz", schedulerScope: "source" }],
  },
] as const satisfies readonly UrgSharedServer[];

export const VINPLUS_SHARED_BACKEND = {
  group: "vinplus",
  host: "inventory-search-api-581547763015.us-central1.run.app",
  sources: ["vinplus", "joliet", "littleton", "pickers", "pipes", "uwrench"],
} as const satisfies SharedApiBackend;

export const HEAVYTRUCKPARTS_SHARED_BACKEND = {
  group: "heavytruckparts",
  host: "heavytruckparts.net",
  sources: ["heavytruckparts", "cstruck", "dutchers"],
} as const satisfies SharedApiBackend;

export const SHARED_API_BACKENDS = [
  VINPLUS_SHARED_BACKEND,
  HEAVYTRUCKPARTS_SHARED_BACKEND,
] as const satisfies readonly SharedApiBackend[];

/**
 * Maps each URG host in `urgServers` to its shared server ID (for example
 * `aviationauto.com` -> `aws`), failing fast if a host is assigned to two
 * different servers.
 */
export function urgSharedServerByHost(
  urgServers: readonly UrgSharedServer[] = URG_SHARED_SERVERS,
): ReadonlyMap<string, string> {
  const byHost = new Map<string, string>();

  for (const { server, hosts } of urgServers) {
    for (const { host } of hosts) {
      const existing = byHost.get(host);

      if (existing !== undefined && existing !== server) {
        throw new Error(
          `URG host "${host}" is assigned to multiple shared servers ("${existing}" and "${server}").`,
        );
      }

      byHost.set(host, server);
    }
  }

  return byHost;
}

/**
 * Derives the coarse source-level scheduler conflict group for every source
 * that shares an upstream origin or API backend with at least one other source.
 *
 * - API backends with >= 2 distinct sources map each source to `backend.group`.
 * - URG shared servers collect distinct sources whose host entries use
 *   `schedulerScope: "source"`. Entries marked `schedulerScope: "host-lane-only"`
 *   (such as `tilghmansautoparts.com` inside multi-tenant `urgiis`) still take
 *   the per-host URG lane in `shared-provider-host.ts` without blocking the
 *   entire coarse scheduler group. When >= 2 distinct `"source"`-scoped sources
 *   share a URG server, each maps to `urg:<server>`.
 * - Fails fast if any source would belong to two different coarse groups.
 */
export function deriveSharedOriginGroupBySource(
  urgServers: readonly UrgSharedServer[] = URG_SHARED_SERVERS,
  apiBackends: readonly SharedApiBackend[] = SHARED_API_BACKENDS,
): ReadonlyMap<string, string> {
  // Validate host uniqueness across servers before deriving source groups.
  urgSharedServerByHost(urgServers);

  const groups = new Map<string, string>();

  const assign = (source: string, group: string) => {
    const existing = groups.get(source);

    if (existing !== undefined && existing !== group) {
      throw new Error(
        `Source "${source}" maps to multiple shared origin groups ("${existing}" and "${group}"). ` +
          `Mark a multi-tenant host as schedulerScope: "host-lane-only" if it should not claim the coarse source group.`,
      );
    }

    groups.set(source, group);
  };

  for (const backend of apiBackends) {
    const uniqueSources = [...new Set(backend.sources)];

    if (uniqueSources.length < 2) continue;

    for (const source of uniqueSources) assign(source, backend.group);
  }

  for (const { server, hosts } of urgServers) {
    const uniqueSources = new Set<string>();

    for (const entry of hosts) {
      if (entry.schedulerScope === "source") uniqueSources.add(entry.source);
    }

    if (uniqueSources.size < 2) continue;

    const group = `urg:${server}`;

    for (const source of uniqueSources) assign(source, group);
  }

  return groups;
}

function normalizeConcurrencyLimit(group: string, limit: number | undefined): number {
  if (limit === undefined) return 1;

  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error(
      `Shared origin group "${group}" has invalid maxConcurrentSources (${String(limit)}); expected a positive integer.`,
    );
  }

  return limit;
}

/**
 * Derives the maximum number of distinct sources in each shared origin group
 * that the scheduler may run concurrently. Defaults to `1` for every shared
 * group unless explicitly raised on the canonical server/backend entry.
 */
export function deriveSharedOriginConcurrencyByGroup(
  urgServers: readonly UrgSharedServer[] = URG_SHARED_SERVERS,
  apiBackends: readonly SharedApiBackend[] = SHARED_API_BACKENDS,
): ReadonlyMap<string, number> {
  // Validate host and source group consistency first.
  deriveSharedOriginGroupBySource(urgServers, apiBackends);

  const limits = new Map<string, number>();

  for (const backend of apiBackends) {
    const uniqueSources = new Set(backend.sources);

    if (uniqueSources.size < 2) continue;

    limits.set(
      backend.group,
      normalizeConcurrencyLimit(backend.group, backend.maxConcurrentSources),
    );
  }

  for (const { server, maxConcurrentSources, hosts } of urgServers) {
    const uniqueSources = new Set<string>();

    for (const entry of hosts) {
      if (entry.schedulerScope === "source") uniqueSources.add(entry.source);
    }

    if (uniqueSources.size < 2) continue;

    const group = `urg:${server}`;
    limits.set(group, normalizeConcurrencyLimit(group, maxConcurrentSources));
  }

  return limits;
}
