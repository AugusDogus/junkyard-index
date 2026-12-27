import { AsyncLocalStorage } from "node:async_hooks";
import { Effect } from "effect";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { autorecyclerOrgGeo } from "~/schema";
import { AutorecyclerProviderError, PersistenceError } from "./errors";
import { Database } from "./context";
import {
  buildMgetBody,
  buildWebsiteLookupMsearchBody,
  fetchAutorecyclerDetailsInitData,
  postAutorecyclerElasticsearchMget,
  postAutorecyclerElasticsearchMsearch,
  type AutorecyclerMgetDoc,
} from "./autorecycler-client";
import { normalizeRegion } from "./normalization";
import type { AutorecyclerOrgGeo } from "./autorecycler-transform";

type AutorecyclerGeoResolution =
  | { status: "resolved"; geo: AutorecyclerOrgGeo }
  | { status: "unresolved"; orgLookup: string };
type DbClient = typeof import("~/lib/db").db | null;
const GEO_RESOLVE_CONCURRENCY = 3;
// Version 0 may contain inventory GPS or another branch's organization address.
const GEO_RESOLUTION_VERSION = 1;
const MAX_PROCESS_GEO_CACHE_ENTRIES = 1_000;
const processGeoCache = new Map<string, AutorecyclerOrgGeo>();

export interface AutorecyclerOrgGeoStore {
  get(orgLookup: string): AutorecyclerOrgGeo | undefined;
  set(geo: AutorecyclerOrgGeo): void;
  recordedUpdates(): AutorecyclerOrgGeo[];
}

const activeOrgGeoStore = new AsyncLocalStorage<AutorecyclerOrgGeoStore>();

function cacheProcessOrgGeo(geo: AutorecyclerOrgGeo): void {
  processGeoCache.delete(geo.orgLookup);
  processGeoCache.set(geo.orgLookup, geo);
  while (processGeoCache.size > MAX_PROCESS_GEO_CACHE_ENTRIES) {
    const oldest = processGeoCache.keys().next().value;
    if (oldest === undefined) break;
    processGeoCache.delete(oldest);
  }
}

export const AutorecyclerOrgGeoStoreContext = {
  current(): AutorecyclerOrgGeoStore | undefined {
    return activeOrgGeoStore.getStore();
  },
  withStore<A>(
    store: AutorecyclerOrgGeoStore,
    run: () => Promise<A>,
  ): Promise<A> {
    return activeOrgGeoStore.run(store, run);
  },
  inMemory(
    initialOrgs: readonly AutorecyclerOrgGeo[] = [],
  ): AutorecyclerOrgGeoStore {
    const byOrg = new Map<string, AutorecyclerOrgGeo>();
    const updatedOrgs = new Map<string, AutorecyclerOrgGeo>();
    for (const geo of initialOrgs) {
      byOrg.set(geo.orgLookup, geo);
      cacheProcessOrgGeo(geo);
    }
    return {
      get(orgLookup) {
        return byOrg.get(orgLookup);
      },
      set(geo) {
        byOrg.set(geo.orgLookup, geo);
        updatedOrgs.set(geo.orgLookup, geo);
        cacheProcessOrgGeo(geo);
      },
      recordedUpdates() {
        return [...updatedOrgs.values()];
      },
    };
  },
} as const;

// Elasticsearch can return operation errors inside an HTTP-200 response.
// Validate before treating a lookup as a miss or persisting any fallback.
const organizationLookupSchema = z.object({
  error: z.never().optional(),
  docs: z.tuple([
    z.union([
      z.object({
        error: z.never().optional(),
        _id: z.string().trim().min(1),
        _type: z.string().optional(),
        found: z.literal(false),
        _source: z.never().optional(),
      }),
      z
        .object({
          error: z.never().optional(),
          _id: z.string().optional(),
          _type: z.string().optional(),
          found: z.literal(true).optional(),
          _source: z.record(z.unknown()),
        })
        .refine(
          (doc) =>
            [doc._id ?? doc._source._id, doc._type ?? doc._source._type].every(
              (value) => typeof value === "string" && value.trim().length > 0,
            ),
          {
            message:
              "Returned organization documents must identify their record ID and type in the envelope or source",
          },
        ),
    ]),
  ]),
});
const websiteLookupSchema = z.object({
  error: z.never().optional(),
  responses: z
    .array(
      z.object({
        error: z.never().optional(),
        hits: z.object({
          hits: z.array(z.object({ _source: z.record(z.unknown()) })).max(1),
        }),
      }),
    )
    .length(1),
});
const detailsRowsSchema = z.array(
  z.object({
    type: z.string().optional(),
    data: z.record(z.unknown()),
    error: z.never().optional(),
    errors: z.never().optional(),
  }),
);

function hasKnownCity(city: string): boolean {
  return city.trim().length > 0 && city.trim().toLowerCase() !== "unknown";
}

export function resolveAutorecyclerSeeds<E, R>(
  seeds: ReadonlyMap<string, string>,
  resolveOne: (params: {
    orgLookup: string;
    inventoryIdSeed: string;
  }) => Effect.Effect<unknown, E, R>,
): Effect.Effect<void, E, R> {
  return Effect.forEach(
    seeds,
    ([orgLookup, inventoryIdSeed]) =>
      resolveOne({ orgLookup, inventoryIdSeed }),
    { concurrency: GEO_RESOLVE_CONCURRENCY, discard: true },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function organizationRecordId(reference: string): string | null {
  const value = reference.trim();
  if (/^\d+x\d+$/.test(value)) return value;
  return /^\d+__LOOKUP__(\d+x\d+)$/.exec(value)?.[1] ?? null;
}

function ownsOrganization(value: unknown, expectedOrg: string): boolean {
  if (typeof value !== "string") return false;
  const actual = value.trim();
  const recordId = organizationRecordId(expectedOrg);
  return recordId !== null && (actual === expectedOrg || actual === recordId);
}

function matchesOrganizationRecord(
  doc: AutorecyclerMgetDoc,
  expectedOrg: string,
): boolean {
  const ids = [doc._id, doc._source?._id].filter(
    (value) => value !== undefined,
  );
  const types = [doc._type, doc._source?._type].filter(
    (value) => value !== undefined,
  );
  return (
    ids.length > 0 &&
    ids.every((id) => ownsOrganization(id, expectedOrg)) &&
    (types.length > 0 || doc.found === false) &&
    types.every((type) => type === "custom.organization")
  );
}

function matchesOrganizationWebsite(
  src: Record<string, unknown>,
  expectedOrg: string,
): boolean {
  return (
    ownsOrganization(src.organization_custom_organization, expectedOrg) &&
    (src._type === undefined || src._type === "custom.website")
  );
}

export function parseOrgGeoFromWebsiteRecord(
  src: Record<string, unknown>,
  expectedOrg: string,
): AutorecyclerOrgGeo | null {
  const want = expectedOrg.trim();
  if (want.length === 0) return null;

  if (!matchesOrganizationWebsite(src, want)) return null;

  const geoUnknown = src.address_geographic_address;
  if (!isRecord(geoUnknown)) return null;
  const lat = geoUnknown.lat;
  const lng = geoUnknown.lng;
  if (
    typeof lat !== "number" ||
    !Number.isFinite(lat) ||
    Math.abs(lat) > 90 ||
    typeof lng !== "number" ||
    !Number.isFinite(lng) ||
    Math.abs(lng) > 180
  )
    return null;

  const components = isRecord(geoUnknown.components)
    ? geoUnknown.components
    : {};
  const state = typeof components.state === "string" ? components.state : "";
  const stateAbbr =
    typeof components["state code"] === "string"
      ? components["state code"]
      : "";
  const city = typeof components.city === "string" ? components.city : "";
  const address =
    typeof geoUnknown.address === "string" ? geoUnknown.address : undefined;
  const locationName =
    typeof src.name_text === "string" && src.name_text.trim().length > 0
      ? src.name_text.trim()
      : "AutoRecycler";
  const locationCity = city && city.trim().length > 0 ? city.trim() : "Unknown";
  const region = normalizeRegion(state, stateAbbr);

  return {
    orgLookup: want,
    lat,
    lng,
    locationName,
    locationCity,
    state: region.state || "Unknown",
    stateAbbr: region.stateAbbr,
    address,
  };
}

export function parseOrgGeoFromOrganizationDoc(
  doc: AutorecyclerMgetDoc,
  expectedOrg: string,
): AutorecyclerOrgGeo | null {
  const want = expectedOrg.trim();
  if (want.length === 0) return null;
  const src = doc._source;
  if (!isRecord(src) || doc.found === false) return null;
  if (!matchesOrganizationRecord(doc, want)) return null;

  const geoUnknown = src.address1_geographic_address;
  if (!isRecord(geoUnknown)) return null;
  const lat = geoUnknown.lat;
  const lng = geoUnknown.lng;
  if (
    typeof lat !== "number" ||
    !Number.isFinite(lat) ||
    Math.abs(lat) > 90 ||
    typeof lng !== "number" ||
    !Number.isFinite(lng) ||
    Math.abs(lng) > 180
  )
    return null;

  const components = isRecord(geoUnknown.components)
    ? geoUnknown.components
    : {};
  const state = typeof components.state === "string" ? components.state : "";
  const stateAbbr =
    typeof components["state code"] === "string"
      ? components["state code"]
      : "";
  const city =
    typeof components.city === "string" && hasKnownCity(components.city)
      ? components.city
      : typeof src.address_city_text === "string"
        ? src.address_city_text
        : "";
  const address =
    typeof geoUnknown.address === "string" ? geoUnknown.address : undefined;
  const locationName =
    typeof src.name_text === "string" && src.name_text.trim().length > 0
      ? src.name_text.trim()
      : "AutoRecycler";
  const locationCity = city && city.trim().length > 0 ? city.trim() : "Unknown";
  const region = normalizeRegion(state, stateAbbr);

  return {
    orgLookup: want,
    lat,
    lng,
    locationName,
    locationCity,
    state: region.state || "Unknown",
    stateAbbr: region.stateAbbr,
    address,
  };
}

/** Inventory GPS can be inherited from a parent yard. Only organization rows prove location. */
export function parseOrgGeoFromDetailsInitData(
  rows: Array<{ type?: string; data?: Record<string, unknown> }>,
  expectedOrg: string,
): AutorecyclerOrgGeo | null {
  const want = expectedOrg.trim();
  if (want.length === 0) return null;

  for (const row of rows) {
    const d = row.data;
    if (!isRecord(d)) continue;
    const geo = parseOrgGeoFromOrganizationDoc(
      { _type: row.type, _source: d },
      want,
    );
    if (geo && hasKnownCity(geo.locationCity)) return geo;
  }
  return null;
}

function upsertAndCacheOrgGeo(params: {
  dbClient: DbClient;
  memory: Map<string, AutorecyclerGeoResolution>;
  geo: AutorecyclerOrgGeo;
}): Effect.Effect<AutorecyclerGeoResolution, PersistenceError> {
  const { dbClient, memory, geo } = params;
  const now = new Date();
  const resolved: AutorecyclerGeoResolution = { status: "resolved", geo };
  const store = AutorecyclerOrgGeoStoreContext.current();

  if (dbClient === null) {
    return Effect.sync(() => {
      if (store) {
        store.set(geo);
      } else {
        cacheProcessOrgGeo(geo);
      }
      memory.set(geo.orgLookup, resolved);
      return resolved;
    });
  }

  return Effect.tryPromise({
    try: () =>
      dbClient
        .insert(autorecyclerOrgGeo)
        .values({
          orgLookup: geo.orgLookup,
          lat: geo.lat,
          lng: geo.lng,
          locationName: geo.locationName,
          locationCity: geo.locationCity,
          state: geo.state,
          stateAbbr: geo.stateAbbr,
          address: geo.address ?? null,
          resolutionVersion: GEO_RESOLUTION_VERSION,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: autorecyclerOrgGeo.orgLookup,
          set: {
            lat: sql`excluded.lat`,
            lng: sql`excluded.lng`,
            locationName: sql`excluded.location_name`,
            locationCity: sql`excluded.location_city`,
            state: sql`excluded.state`,
            stateAbbr: sql`excluded.state_abbr`,
            address: sql`excluded.address`,
            resolutionVersion: sql`excluded.resolution_version`,
            updatedAt: sql`excluded.updated_at`,
          },
        }),
    catch: (cause) =>
      new PersistenceError({ operation: "autorecyclerOrgGeo.upsert", cause }),
  }).pipe(
    Effect.tap(() => Effect.sync(() => memory.set(geo.orgLookup, resolved))),
    Effect.as(resolved),
  );
}

export function createAutorecyclerOrgGeoResolver() {
  // Missing metadata is retryable next chunk/run, never persisted as verified geography.
  const memory = new Map<string, AutorecyclerGeoResolution>();
  let geoLookupCount = 0;
  let geoHitMemory = 0;
  let geoHitDb = 0;
  let geoFetches = 0;
  let geoMissAfterFetch = 0;

  const getStats = () => ({
    geoLookupCount,
    geoHitMemory,
    geoHitDb,
    geoFetches,
    geoMissAfterFetch,
  });

  const resolveOneEffect = (params: {
    orgLookup: string;
    inventoryIdSeed: string;
  }): Effect.Effect<
    AutorecyclerGeoResolution,
    PersistenceError | AutorecyclerProviderError,
    Database
  > =>
    Effect.gen(function* () {
      const orgLookup = params.orgLookup.trim();
      const { inventoryIdSeed } = params;
      const recordId = organizationRecordId(orgLookup);
      if (!recordId) {
        return yield* new AutorecyclerProviderError({
          from: -1,
          cause: new Error(
            `Invalid AutoRecycler organization reference ${orgLookup}: expected <digits>__LOOKUP__<digits>x<digits> or a bare record ID. Check the inventory organization reference before retrying.`,
          ),
        });
      }
      geoLookupCount++;

      const cachedMem = memory.get(orgLookup);
      if (cachedMem) {
        geoHitMemory++;
        return cachedMem;
      }

      const dbClient = yield* Database;
      const store = AutorecyclerOrgGeoStoreContext.current();
      if (dbClient === null) {
        const cached = store?.get(orgLookup) ?? processGeoCache.get(orgLookup);
        if (cached && hasKnownCity(cached.locationCity)) {
          geoHitDb++;
          const resolved: AutorecyclerGeoResolution = {
            status: "resolved",
            geo: cached,
          };
          memory.set(orgLookup, resolved);
          return resolved;
        }
      } else {
        const [existing] = yield* Effect.tryPromise({
          try: () =>
            dbClient
              .select()
              .from(autorecyclerOrgGeo)
              .where(eq(autorecyclerOrgGeo.orgLookup, orgLookup))
              .limit(1),
          catch: (cause) =>
            new PersistenceError({
              operation: "autorecyclerOrgGeo.select",
              cause,
            }),
        }).pipe(
          Effect.tapError((e) =>
            Effect.logError(
              `[AutoRecycler geo] DB select failed for org=${orgLookup}: ${e.message}`,
            ),
          ),
        );

        if (
          existing &&
          existing.resolutionVersion === GEO_RESOLUTION_VERSION &&
          hasKnownCity(existing.locationCity)
        ) {
          geoHitDb++;
          const mapped: AutorecyclerOrgGeo = {
            orgLookup: existing.orgLookup,
            lat: existing.lat,
            lng: existing.lng,
            locationName: existing.locationName,
            locationCity: existing.locationCity,
            state: existing.state,
            stateAbbr: existing.stateAbbr,
            address: existing.address ?? undefined,
          };
          const resolved: AutorecyclerGeoResolution = {
            status: "resolved",
            geo: mapped,
          };
          memory.set(orgLookup, resolved);
          return resolved;
        }
      }

      geoFetches++;

      const mget = yield* Effect.tryPromise({
        try: async () => {
          const response = organizationLookupSchema.parse(
            await postAutorecyclerElasticsearchMget(
              buildMgetBody([recordId]),
              orgLookup,
            ),
          );
          const doc = response.docs[0];
          if (!matchesOrganizationRecord(doc, orgLookup)) {
            throw new Error(
              `Expected organization record ${recordId}; all returned IDs must match and all supplied types must be custom.organization`,
            );
          }
          return doc;
        },
        catch: (cause) =>
          new AutorecyclerProviderError({
            from: -1,
            cause: new Error(
              `organization mget orgLookup=${orgLookup} recordId=${recordId}: ${cause instanceof Error ? cause.message : String(cause)}. Cached geography is unchanged; inspect the provider response before retrying.`,
              { cause },
            ),
          }),
      }).pipe(
        Effect.tapError((e) =>
          Effect.logError(`[AutoRecycler geo] ${e.message}`),
        ),
      );

      const parsedFromOrganization = parseOrgGeoFromOrganizationDoc(
        mget,
        orgLookup,
      );
      if (
        parsedFromOrganization &&
        hasKnownCity(parsedFromOrganization.locationCity)
      ) {
        return yield* upsertAndCacheOrgGeo({
          dbClient,
          memory,
          geo: parsedFromOrganization,
        }).pipe(
          Effect.tapError((e) =>
            Effect.logError(
              `[AutoRecycler geo] DB upsert failed for org=${orgLookup}: ${e.message}`,
            ),
          ),
        );
      }

      const website = yield* Effect.tryPromise({
        try: async () => {
          const res = websiteLookupSchema.parse(
            await postAutorecyclerElasticsearchMsearch(
              buildWebsiteLookupMsearchBody(orgLookup),
              orgLookup,
            ),
          );
          const website = res.responses[0]?.hits.hits[0]?._source ?? null;
          if (website && !matchesOrganizationWebsite(website, orgLookup)) {
            throw new Error(
              `Expected a website owned by organization ${orgLookup} with type custom.website when supplied`,
            );
          }
          return website;
        },
        catch: (cause) =>
          new AutorecyclerProviderError({
            from: -1,
            cause: new Error(
              `website msearch orgLookup=${orgLookup}: ${cause instanceof Error ? cause.message : String(cause)}. Cached geography is unchanged; inspect the provider response before retrying.`,
              {
                cause,
              },
            ),
          }),
      }).pipe(
        Effect.tapError((e) =>
          Effect.logError(`[AutoRecycler geo] ${e.message}`),
        ),
      );

      const parsedFromWebsite = website
        ? parseOrgGeoFromWebsiteRecord(website, orgLookup)
        : null;
      if (parsedFromWebsite && hasKnownCity(parsedFromWebsite.locationCity)) {
        return yield* upsertAndCacheOrgGeo({
          dbClient,
          memory,
          geo: parsedFromWebsite,
        }).pipe(
          Effect.tapError((e) =>
            Effect.logError(
              `[AutoRecycler geo] DB upsert failed for org=${orgLookup}: ${e.message}`,
            ),
          ),
        );
      }

      const rows = yield* Effect.tryPromise({
        try: async () => {
          const rows = detailsRowsSchema.parse(
            await fetchAutorecyclerDetailsInitData(inventoryIdSeed, orgLookup),
          );
          for (const row of rows) {
            if (
              row.type !== "custom.organization" &&
              row.data._type !== "custom.organization" &&
              !ownsOrganization(row.data._id, orgLookup)
            )
              continue;
            const id = row.data._id;
            if (
              typeof id !== "string" ||
              !organizationRecordId(id) ||
              !matchesOrganizationRecord(
                { _type: row.type, _source: row.data },
                id,
              )
            ) {
              throw new Error(
                "Expected init/data organization rows to identify their record ID with consistent custom.organization types",
              );
            }
          }
          return rows;
        },
        catch: (cause) =>
          new AutorecyclerProviderError({
            from: -1,
            cause: new Error(
              `details init/data orgLookup=${orgLookup} inventoryId=${inventoryIdSeed}: ${cause instanceof Error ? cause.message : String(cause)}`,
              { cause },
            ),
          }),
      }).pipe(
        Effect.tapError((e) =>
          Effect.logError(`[AutoRecycler geo] ${e.message}`),
        ),
      );

      const parsed = parseOrgGeoFromDetailsInitData(rows, orgLookup);
      if (!parsed) {
        geoMissAfterFetch++;
        const unresolved: AutorecyclerGeoResolution = {
          status: "unresolved",
          orgLookup,
        };
        memory.set(orgLookup, unresolved);
        return unresolved;
      }
      return yield* upsertAndCacheOrgGeo({
        dbClient,
        memory,
        geo: parsed,
      }).pipe(
        Effect.tapError((e) =>
          Effect.logError(
            `[AutoRecycler geo] DB upsert failed for org=${orgLookup}: ${e.message}`,
          ),
        ),
      );
    });

  /** Resolve many independent orgs with bounded provider concurrency. */
  const resolveBatchEffect = (
    seeds: ReadonlyMap<string, string>,
  ): Effect.Effect<
    void,
    PersistenceError | AutorecyclerProviderError,
    Database
  > => resolveAutorecyclerSeeds(seeds, resolveOneEffect);

  return {
    getCached: (orgLookup: string) => memory.get(orgLookup),
    resolveOneEffect,
    resolveBatchEffect,
    getStats,
  };
}
