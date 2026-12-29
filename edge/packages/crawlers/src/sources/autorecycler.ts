import {
  PageBody,
  VehicleResult,
  documentedOverride,
  inventoryVin,
  inventoryVinWithCheckDigit,
  normalizeCanonicalMake,
  type CensusVehicle,
  type PageRequest,
  type PriorRunSnapshot,
  type RawRowObservation,
  type ReadOutcome,
  type RejectedRowObservation,
  type SourceDefinition,
  type YardDefinition,
  type YardGuardFailure,
} from "../engine/public.ts";
import {
  ARIO_API_ORIGIN,
  ARIO_DUPLICATE_RATIO_LIMIT,
  ARIO_HOURLY_REQUEST_BUDGET,
  ARIO_MAX_CONSECUTIVE_RATE_LIMITS,
  ARIO_PER_YARD_LIMIT,
  ARIO_PUBLISHABLE_KEY,
  ARIO_RATE_LIMIT_FALLBACK_MS,
  ARIO_REJECTION_RATIO_LIMIT,
  ARIO_ROLLING_WINDOW_MS,
  ARIO_SITE_HEADERS,
  AUTORECYCLER_MAX_PAGES,
  MAX_QUARANTINED_ARIO_YARDS,
  arioDateIso,
  arioPhotoUrl,
  baughmansPhotoCandidate,
  buildArioDirectoryRequest,
  buildArioSearchPageRequest,
  buildBubbleDetailsInitRequest,
  buildBubbleFreshnessPageRequest,
  buildBubbleGlobalPageRequest,
  buildBubbleMgetRequest,
  buildBubbleWebsiteGeoSearchRequest,
  buildBubbleYardDefinition,
  extractArioBundlePath,
  extractArioPublishableKey,
  extractOrgRecordId,
  isVinlessBubbleCatalogRecord,
  parseArioDirectory,
  parseArioGroupedPage,
  parseArioSearchRequestSlugs,
  parseAutorecyclerNameText,
  parseBubbleDetailsInitData,
  parseBubbleInventoryPage,
  parseBubbleOrgMget,
  parseBubbleWebsiteGeoSearch,
  parseBubbleWebsiteMget,
  transformArioItemToVehicle,
  transformBubbleHitToVehicle,
  type ArioItemRecord,
  type BubbleInventorySource,
  type BubbleOrgDecision,
  type BubbleOrgGeo,
} from "../platforms/autorecycler-protocol.ts";
import {
  ARIO_CUSTOMER_YARDS,
  ARIO_ORIGIN,
  ARIO_YARD_BY_CODE,
  ARIO_YARD_BY_SLUG,
  AUTORECYCLER_BUBBLE_ORIGIN,
  AUTORECYCLER_LOOKUP_PREFIX,
  BAUGHMANS_RECENT_AGE_MS,
  BAUGHMANS_SLUG,
  isFreshAutorecyclerDate,
  requiresArioCheckDigit,
  selectAutorecyclerFeed,
} from "../platforms/autorecycler-yards.ts";

export interface AutorecyclerArioRow {
  readonly kind: "ario";
  readonly item: ArioItemRecord;
  readonly resolvedImageUrl: string | null;
}

export interface AutorecyclerBubbleRow {
  readonly kind: "bubble";
  readonly source: BubbleInventorySource;
}

export type AutorecyclerRow = AutorecyclerArioRow | AutorecyclerBubbleRow;

type ArioYardRuntime = {
  readonly yard: YardDefinition;
  readonly openingTotal: number | null;
  readonly newestFreshMs: number | null;
  readonly activeCount: number;
  readonly validItemCount: number;
  readonly rejectedCount: number;
  readonly hasParseableDate: boolean;
  readonly status: "pending" | "ario" | "quarantined" | "stale" | "legacy";
  readonly completed: boolean;
  readonly quarantineDetail: string | null;
};

type PendingBaughmansPhoto = {
  readonly item: ArioItemRecord;
  readonly candidateUrl: string;
};

export type AutorecyclerState = {
  readonly asOf: number | null;
  readonly freshnessPages: number;
  readonly legacyNewestByOrgId: Readonly<Record<string, number>>;
  readonly legacyInvSeedByOrgId: Readonly<Record<string, string>>;
  readonly orgDecisionByOrgId: Readonly<Record<string, BubbleOrgDecision>>;
  readonly bubbleGeoByOrgId: Readonly<Record<string, BubbleOrgGeo>>;
  readonly bubbleWebsiteRefByOrgId: Readonly<Record<string, string>>;
  readonly bubbleWebsiteUrlByOrgId: Readonly<Record<string, string | null>>;
  readonly pendingGeoFallbackOrgIds: readonly string[];
  readonly arioPublishableKey: string | null;
  readonly arioYards: Readonly<Record<string, ArioYardRuntime>>;
  readonly arioGuardsEvaluated: boolean;
  readonly pendingBaughmansPhotos: Readonly<Record<string, PendingBaughmansPhoto>>;
  readonly activeBubbleOrgIds: readonly string[];
  readonly bubblePhaseStarted: boolean;
  readonly bubbleGlobalPages: number;
  readonly legacyDateEvidence: Readonly<Record<string, boolean>>;
};

const INITIAL_STATE: AutorecyclerState = {
  asOf: null,
  freshnessPages: 0,
  legacyNewestByOrgId: {},
  legacyInvSeedByOrgId: {},
  orgDecisionByOrgId: {},
  bubbleGeoByOrgId: {},
  bubbleWebsiteRefByOrgId: {},
  bubbleWebsiteUrlByOrgId: {},
  pendingGeoFallbackOrgIds: [],
  arioPublishableKey: null,
  arioYards: {},
  arioGuardsEvaluated: false,
  pendingBaughmansPhotos: {},
  activeBubbleOrgIds: [],
  bubblePhaseStarted: false,
  bubbleGlobalPages: 0,
  legacyDateEvidence: {},
};

function buildArioHomeRequest(): PageRequest {
  return {
    key: "ario:home",
    kind: "directory",
    url: ARIO_ORIGIN,
    method: "GET",
    extraHeaders: ARIO_SITE_HEADERS,
    expectedMime: "text/html",
  };
}

function buildArioBundleRequest(bundlePath: string): PageRequest {
  return {
    key: "ario:bundle",
    kind: "directory",
    url: `${ARIO_ORIGIN}${bundlePath}`,
    method: "GET",
    extraHeaders: ARIO_SITE_HEADERS,
    expectedMime: "text/html",
    allowedContentTypes: ["application/javascript", "text/javascript", "application/x-javascript"],
  };
}

function priorPhotoByStock(
  priorRun: PriorRunSnapshot | undefined,
  yardCode: string,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const list: readonly CensusVehicle[] | undefined = priorRun?.priorVehiclesByYard?.get(yardCode);

  for (const v of list ?? []) {
    const stock = v.stockNumber?.trim().toUpperCase() ?? "";

    if (stock.length > 0 && v.imageUrl !== null && v.imageUrl.length > 0) {
      map.set(stock, v.imageUrl);
    }
  }

  return map;
}

function priorYardCount(priorRun: PriorRunSnapshot | undefined, yardCode: string): number {
  return Math.max(
    priorRun?.priorCountsByYard.get(yardCode) ?? 0,
    priorRun?.priorVehiclesByYard?.get(yardCode)?.length ?? 0,
  );
}

interface BubblePhaseStep {
  readonly next: readonly PageRequest[];
  readonly discoveredYards: readonly YardDefinition[];
  readonly state: AutorecyclerState;
}

/**
 * Resolve all fallback org geos first, then fetch all missing custom.website docs
 * in a single uniquely-keyed mget batch so doneKeySet can never collide and skip
 * the Bubble global crawl.
 */
function startBubblePhaseOrMetadata(state: AutorecyclerState): BubblePhaseStep {
  const nextFallbackOrgId = state.pendingGeoFallbackOrgIds[0];

  if (nextFallbackOrgId !== undefined) {
    const orgLookup = `${AUTORECYCLER_LOOKUP_PREFIX}${nextFallbackOrgId}`;

    return {
      next: [buildBubbleWebsiteGeoSearchRequest(orgLookup)],
      discoveredYards: [],
      state,
    };
  }

  const missingWebsiteIds: string[] = [];

  for (const orgId of state.activeBubbleOrgIds) {
    if (state.bubbleGeoByOrgId[orgId] === undefined) continue;

    if (orgId in state.bubbleWebsiteUrlByOrgId) continue;

    const webId = state.bubbleWebsiteRefByOrgId[orgId];

    if (webId !== undefined && !missingWebsiteIds.includes(webId)) {
      missingWebsiteIds.push(webId);
    }
  }

  if (missingWebsiteIds.length > 0) {
    const sortedKey = [...missingWebsiteIds].sort().join(",");

    return {
      next: [buildBubbleMgetRequest(`bubble:website-mget:${sortedKey}`, missingWebsiteIds)],
      discoveredYards: [],
      state,
    };
  }

  const discoveredYards: YardDefinition[] = [];

  for (const orgId of state.activeBubbleOrgIds) {
    const geo = state.bubbleGeoByOrgId[orgId];

    if (geo === undefined) continue;
    const websiteUrl = state.bubbleWebsiteUrlByOrgId[orgId] ?? null;
    discoveredYards.push(buildBubbleYardDefinition(geo, websiteUrl));
  }

  return {
    next: [buildBubbleGlobalPageRequest(null, 0)],
    discoveredYards,
    state: { ...state, bubblePhaseStarted: true },
  };
}

function parseArioSearchKey(key: string): {
  readonly kind: "group" | "backfill";
  readonly offset: number;
  readonly slug?: string | undefined;
} | null {
  const groupMatch = /^ario:search:(\d+)$/u.exec(key);

  if (groupMatch?.[1] !== undefined) {
    return { kind: "group", offset: Number(groupMatch[1]) };
  }

  const backfillMatch = /^ario:backfill:([^:]+):(\d+)$/u.exec(key);

  if (backfillMatch?.[1] !== undefined && backfillMatch[2] !== undefined) {
    return { kind: "backfill", slug: backfillMatch[1], offset: Number(backfillMatch[2]) };
  }

  return null;
}

function evaluateArioItemValid(
  item: ArioItemRecord,
  config: (typeof ARIO_CUSTOMER_YARDS)[number],
): { readonly valid: true; readonly vin: string } | { readonly valid: false } {
  const year = Number(item.year);
  const parseVin = requiresArioCheckDigit(config) ? inventoryVinWithCheckDigit : inventoryVin;
  const vin = parseVin(item.vin ?? "", String(item.year ?? ""));
  const make = normalizeCanonicalMake(item.arioMake || item.make || "");
  const model = (item.arioModel || item.model || "").trim();

  if (
    vin === null ||
    !Number.isInteger(year) ||
    year < 1886 ||
    year > 2100 ||
    make.length === 0 ||
    model.length === 0
  ) {
    return { valid: false };
  }

  return { valid: true, vin };
}

function queueArioItemEmission(input: {
  readonly slug: string;
  readonly item: ArioItemRecord;
  readonly yard: YardDefinition;
  readonly asOf: number;
  readonly priorPhotos: ReadonlyMap<string, string>;
  readonly cars: RawRowObservation<AutorecyclerRow>[];
  readonly nextPages: PageRequest[];
  readonly pendingPhotos: Record<string, PendingBaughmansPhoto>;
}): void {
  const feedPhoto = arioPhotoUrl(input.item.imageUrl);

  if (feedPhoto !== null || input.slug !== BAUGHMANS_SLUG) {
    input.cars.push({
      yardCode: input.yard.code,
      identityKey: input.item.id,
      row: { kind: "ario", item: input.item, resolvedImageUrl: feedPhoto },
    });

    return;
  }

  const candidate = baughmansPhotoCandidate(input.item.stock);

  if (candidate === null) {
    input.cars.push({
      yardCode: input.yard.code,
      identityKey: input.item.id,
      row: { kind: "ario", item: input.item, resolvedImageUrl: null },
    });

    return;
  }

  const stockKey = input.item.stock?.trim().toUpperCase() ?? "";

  if (stockKey.length > 0 && input.priorPhotos.get(stockKey) === candidate) {
    input.cars.push({
      yardCode: input.yard.code,
      identityKey: input.item.id,
      row: { kind: "ario", item: input.item, resolvedImageUrl: candidate },
    });

    return;
  }

  const placedIso = arioDateIso(input.item);
  const placedMs = placedIso !== null ? Date.parse(placedIso) : NaN;

  if (Number.isFinite(placedMs) && input.asOf - placedMs >= BAUGHMANS_RECENT_AGE_MS) {
    input.cars.push({
      yardCode: input.yard.code,
      identityKey: input.item.id,
      row: { kind: "ario", item: input.item, resolvedImageUrl: candidate },
    });

    return;
  }

  input.pendingPhotos[input.item.id] = { item: input.item, candidateUrl: candidate };
  input.nextPages.push({
    key: `ario:baughmans-photo:${input.item.id}`,
    kind: "enrichment",
    url: candidate,
    method: "HEAD",
    expectedMime: "image/*",
    allowedStatuses: [404],
    yardCode: input.yard.code,
  });
}

function activeArioSlugsForOffset(
  arioYards: Readonly<Record<string, ArioYardRuntime>>,
  offset: number,
): readonly string[] {
  const slugs: string[] = [];

  for (const cfg of ARIO_CUSTOMER_YARDS) {
    const rt = arioYards[cfg.slug];

    if (rt === undefined || rt.status === "quarantined") continue;

    if (offset === 0 || (rt.openingTotal ?? 0) > offset) {
      slugs.push(cfg.slug);
    }
  }

  return slugs;
}

function countQuarantinedArioYards(arioYards: Readonly<Record<string, ArioYardRuntime>>): number {
  let count = 0;

  for (const rt of Object.values(arioYards)) {
    if (rt.status === "quarantined") count += 1;
  }

  return count;
}

interface FinalizedArioStep {
  readonly next: readonly PageRequest[];
  readonly discoveredYards: readonly YardDefinition[];
  readonly guardFailures: readonly YardGuardFailure[];
  readonly state: AutorecyclerState;
}

function finalizeArioSelection(
  state: AutorecyclerState,
  priorRun: PriorRunSnapshot | undefined,
): FinalizedArioStep {
  const asOf = state.asOf ?? Date.now();
  const nextArioYards = { ...state.arioYards };
  const discoveredYards: YardDefinition[] = [];
  const guardFailures: YardGuardFailure[] = [];
  const excludedLegacyIds = new Set<string>();

  for (const cfg of ARIO_CUSTOMER_YARDS) {
    const rt = nextArioYards[cfg.slug];

    if (rt === undefined) continue;

    if (rt.status === "quarantined") {
      if (cfg.legacyId) excludedLegacyIds.add(cfg.legacyId);
      discoveredYards.push(rt.yard);
      guardFailures.push({
        yardCode: rt.yard.code,
        reason: "owner-or-config-changed",
        detail:
          rt.quarantineDetail ?? `Ario ${cfg.slug} was quarantined during rank-window enumeration.`,
      });
      continue;
    }

    if (rt.activeCount > 0 && !rt.hasParseableDate) {
      throw new Error(
        `Ario ${cfg.slug} has ${rt.activeCount} listings but no parseable addition dates.`,
      );
    }

    const legacyNewest =
      cfg.legacyId !== undefined && cfg.legacyId !== null
        ? (state.legacyNewestByOrgId[cfg.legacyId] ?? null)
        : null;

    const selection = selectAutorecyclerFeed(rt.newestFreshMs, legacyNewest, asOf);

    if (selection === "ario") {
      if (cfg.legacyId) excludedLegacyIds.add(cfg.legacyId);
      nextArioYards[cfg.slug] = { ...rt, status: "ario" };
      discoveredYards.push(rt.yard);
      continue;
    }

    if (selection === "stale") {
      if (cfg.legacyId) excludedLegacyIds.add(cfg.legacyId);
      const priorCount = priorYardCount(priorRun, rt.yard.code);
      nextArioYards[cfg.slug] = { ...rt, status: "stale" };

      if (rt.activeCount > 0) {
        if (priorCount > 0) {
          discoveredYards.push({ ...rt.yard, initialMinimumCount: 0 });
        }
      } else if (priorCount > 0) {
        discoveredYards.push(rt.yard);
        guardFailures.push({
          yardCode: rt.yard.code,
          reason: "below-minimum-floor",
          detail: `Ario ${cfg.slug} had ${priorCount} prior cars but returned 0 active listings (total_matching=${String(rt.openingTotal ?? 0)}); holding prior inventory.`,
        });
      }

      continue;
    }

    nextArioYards[cfg.slug] = { ...rt, status: "legacy" };
  }

  const activeBubbleOrgIds = Object.keys(state.legacyNewestByOrgId).filter(
    (id) => !excludedLegacyIds.has(id) && state.orgDecisionByOrgId[id] === "independent",
  );

  const pendingGeoFallbackOrgIds = activeBubbleOrgIds.filter(
    (id) => state.bubbleGeoByOrgId[id] === undefined,
  );

  const afterArioState: AutorecyclerState = {
    ...state,
    arioYards: nextArioYards,
    activeBubbleOrgIds,
    pendingGeoFallbackOrgIds,
  };

  const bubbleStep = startBubblePhaseOrMetadata(afterArioState);

  return {
    next: bubbleStep.next,
    discoveredYards: [...discoveredYards, ...bubbleStep.discoveredYards],
    guardFailures,
    state: bubbleStep.state,
  };
}

interface PostArioGuardStep {
  readonly guardFailures: readonly YardGuardFailure[];
  readonly state: AutorecyclerState;
}

/**
 * Evaluate exact per-yard Ario guards (minimumInventory, 10% rejection, 25% duplicates)
 * using the engine's exact full-VIN `seenCountByYard` after all Ario group and backfill
 * pages have been processed.
 */
function evaluatePostArioGuards(
  state: AutorecyclerState,
  seenCountByYard: ReadonlyMap<string, number> | undefined,
): PostArioGuardStep {
  if (state.arioGuardsEvaluated) {
    return { guardFailures: [], state };
  }

  if (countQuarantinedArioYards(state.arioYards) > MAX_QUARANTINED_ARIO_YARDS) {
    throw new Error(
      `Ario quarantined yards exceed the 10% yard limit (${MAX_QUARANTINED_ARIO_YARDS} of ${ARIO_CUSTOMER_YARDS.length}).`,
    );
  }

  const nextArioYards = { ...state.arioYards };
  const guardFailures: YardGuardFailure[] = [];

  for (const cfg of ARIO_CUSTOMER_YARDS) {
    const rt = nextArioYards[cfg.slug];

    if (rt === undefined || rt.status !== "ario") continue;

    const pendingPhotos =
      cfg.slug === BAUGHMANS_SLUG ? Object.keys(state.pendingBaughmansPhotos).length : 0;

    const exactUniqueAccepted = (seenCountByYard?.get(rt.yard.code) ?? 0) + pendingPhotos;
    const exactDuplicates = Math.max(0, rt.validItemCount - exactUniqueAccepted);
    const observed = rt.validItemCount + rt.rejectedCount;
    const minInv = cfg.minimumInventory ?? 0;

    const failedGuard =
      exactUniqueAccepted < Math.max(1, minInv) ||
      rt.rejectedCount > observed * ARIO_REJECTION_RATIO_LIMIT ||
      exactDuplicates > observed * ARIO_DUPLICATE_RATIO_LIMIT;

    if (failedGuard) {
      const detail = `Ario ${cfg.slug} failed yard guards (${exactUniqueAccepted} accepted, min ${minInv}; ${rt.rejectedCount} rejected, ${exactDuplicates} duplicates of ${observed}).`;

      nextArioYards[cfg.slug] = {
        ...rt,
        status: "quarantined",
        quarantineDetail: detail,
      };
      guardFailures.push({
        yardCode: rt.yard.code,
        reason: "owner-or-config-changed",
        detail,
      });
    }
  }

  return {
    guardFailures,
    state: { ...state, arioYards: nextArioYards, arioGuardsEvaluated: true },
  };
}

export const AUTORECYCLER_SOURCE: SourceDefinition<AutorecyclerRow, AutorecyclerState> = {
  source: "autorecycler",
  yards: { kind: "discovered" },
  site: {
    baseUrl: AUTORECYCLER_BUBBLE_ORIGIN,
    platform: "autorecycler",
    transport: "http",
    limits: {
      requestTimeoutMs: documentedOverride(
        45_000,
        "Bubble Elasticsearch msearch and Ario grouped search take up to 45s.",
      ),
      spacingMs: documentedOverride(
        2_200,
        "Ario Supabase edge function requires 2.2s spacing between requests.",
      ),
      maxBodyBytes: documentedOverride(
        10 * 1024 * 1024,
        "Ario grouped 34-yard rank-window JSON responses exceed 3.4 MiB.",
      ),
    },
    originRateBudgets: [
      {
        key: "ario",
        origins: [ARIO_ORIGIN, ARIO_API_ORIGIN],
        maxRequests: ARIO_HOURLY_REQUEST_BUDGET,
        windowMs: ARIO_ROLLING_WINDOW_MS,
        fallbackCooldownMs: ARIO_RATE_LIMIT_FALLBACK_MS,
        maxConsecutiveDeferrals: ARIO_MAX_CONSECUTIVE_RATE_LIMITS,
      },
    ],
  },

  start: () => ({
    pages: [buildBubbleFreshnessPageRequest(null, Date.now(), 0)],
    initialState: INITIAL_STATE,
  }),

  read: (page, body, ctx): ReadOutcome<AutorecyclerRow, AutorecyclerState> => {
    const raw = PageBody.readText(body);
    const state = ctx.state;

    // Phase 1: Bubble freshness discovery
    if (page.key.startsWith("bubble:freshness:")) {
      const asOf = state.asOf ?? body.fetchedAt;
      const beforeMatch = /^bubble:freshness:\d+:(.+)$/u.exec(page.key);
      const beforeToken = beforeMatch?.[1] ?? "start";
      const beforeId = beforeToken === "start" ? null : beforeToken;

      if (state.freshnessPages >= AUTORECYCLER_MAX_PAGES) {
        throw new Error(
          `AutoRecycler freshness discovery exceeded ${AUTORECYCLER_MAX_PAGES} pages.`,
        );
      }

      const parsed = parseBubbleInventoryPage(raw, beforeId);
      const nextNewest = { ...state.legacyNewestByOrgId };
      const nextSeeds = { ...state.legacyInvSeedByOrgId };

      for (const hit of parsed.hits) {
        const src = hit.source;

        if (src === null) continue;
        const date = src.added_date_date;
        const orgRef = src.organization_custom_organization?.trim() ?? "";
        const orgId = extractOrgRecordId(orgRef);

        if (orgId === null) continue;

        const parsedName = parseAutorecyclerNameText(src.name_text, src.vehicle_year_number);
        const yearStr = parsedName !== null ? String(parsedName.year) : "";
        const vinText = src.vin_text;

        if (
          date !== null &&
          isFreshAutorecyclerDate(date, asOf) &&
          vinText !== null &&
          inventoryVin(vinText, yearStr) !== null
        ) {
          nextNewest[orgId] = Math.max(nextNewest[orgId] ?? -Infinity, date);

          if (nextSeeds[orgId] === undefined && src.inventory_id_text !== null) {
            const invId = src.inventory_id_text.trim();

            if (invId.length > 0) nextSeeds[orgId] = invId;
          }
        }
      }

      const nextState: AutorecyclerState = {
        ...state,
        asOf,
        freshnessPages: state.freshnessPages + 1,
        legacyNewestByOrgId: nextNewest,
        legacyInvSeedByOrgId: nextSeeds,
      };

      if (parsed.lastId !== null) {
        return {
          next: [buildBubbleFreshnessPageRequest(parsed.lastId, asOf, nextState.freshnessPages)],
          state: nextState,
        };
      }

      const freshOrgIds = Object.keys(nextNewest);

      if (freshOrgIds.length > 0) {
        return {
          next: [buildBubbleMgetRequest("bubble:org-mget", freshOrgIds)],
          state: nextState,
        };
      }

      return {
        next: [buildArioHomeRequest()],
        state: nextState,
      };
    }

    // Phase 1b: Bubble org policy + geo + website reference lookup via mget
    if (page.key === "bubble:org-mget") {
      const freshOrgIds = Object.keys(state.legacyNewestByOrgId);
      const records = parseBubbleOrgMget(raw, freshOrgIds);
      const decisions = { ...state.orgDecisionByOrgId };
      const geos = { ...state.bubbleGeoByOrgId };
      const webRefs = { ...state.bubbleWebsiteRefByOrgId };
      const filteredNewest: Record<string, number> = {};

      for (const rec of records) {
        decisions[rec.id] = rec.decision;

        if (rec.decision === "direct-provider") continue;
        const newest = state.legacyNewestByOrgId[rec.id];

        if (newest !== undefined) filteredNewest[rec.id] = newest;

        if (rec.geo !== null) geos[rec.id] = rec.geo;

        if (rec.websiteId !== null) webRefs[rec.id] = rec.websiteId;
      }

      return {
        next: [buildArioHomeRequest()],
        state: {
          ...state,
          legacyNewestByOrgId: filteredNewest,
          orgDecisionByOrgId: decisions,
          bubbleGeoByOrgId: geos,
          bubbleWebsiteRefByOrgId: webRefs,
        },
      };
    }

    // Phase 2a: Ario homepage -> discover JS bundle path
    if (page.key === "ario:home") {
      const bundlePath = extractArioBundlePath(raw);

      return {
        next: [buildArioBundleRequest(bundlePath)],
        state,
      };
    }

    // Phase 2b: Ario JS bundle -> extract publishable key
    if (page.key === "ario:bundle") {
      const apiKey = extractArioPublishableKey(raw);

      const nextState: AutorecyclerState = {
        ...state,
        arioPublishableKey: apiKey,
      };

      return {
        next: [buildArioDirectoryRequest(apiKey)],
        state: nextState,
      };
    }

    // Phase 2c: Ario public directory -> validate all 34 customer yards
    if (page.key === "ario:directory") {
      const apiKey = state.arioPublishableKey ?? ARIO_PUBLISHABLE_KEY;
      const yardsBySlug = parseArioDirectory(raw);
      const arioYards: Record<string, ArioYardRuntime> = {};

      for (const cfg of ARIO_CUSTOMER_YARDS) {
        const yard = yardsBySlug.get(cfg.slug);

        if (yard === undefined) {
          throw new Error(`Ario directory missing expected yard ${cfg.slug}.`);
        }

        arioYards[cfg.slug] = {
          yard,
          openingTotal: null,
          newestFreshMs: null,
          activeCount: 0,
          validItemCount: 0,
          rejectedCount: 0,
          hasParseableDate: false,
          status: "pending",
          completed: false,
          quarantineDetail: null,
        };
      }

      const slugs = ARIO_CUSTOMER_YARDS.map((y) => y.slug);
      const nextState: AutorecyclerState = { ...state, arioYards };

      return {
        next: [
          buildArioSearchPageRequest({
            key: "ario:search:0",
            apiKey,
            slugs,
            offset: 0,
          }),
        ],
        state: nextState,
      };
    }

    // Phase 3b: Baughmans HEAD photo check for cars under 7 days old
    if (page.key.startsWith("ario:baughmans-photo:")) {
      const itemId = page.key.slice("ario:baughmans-photo:".length);
      const pending = state.pendingBaughmansPhotos[itemId];
      const nextPending = { ...state.pendingBaughmansPhotos };

      delete nextPending[itemId];

      const baughmansRt = state.arioYards[BAUGHMANS_SLUG];

      if (pending === undefined || baughmansRt === undefined) {
        return {
          empty: { kind: "confirmed-empty" },
          state: { ...state, pendingBaughmansPhotos: nextPending },
        };
      }

      const ct = body.contentType?.split(";")[0]?.trim().toLowerCase() ?? "";

      const exists =
        body.status >= 200 && body.status < 300 && (ct.length === 0 || ct.startsWith("image/"));

      return {
        cars: [
          {
            yardCode: baughmansRt.yard.code,
            identityKey: pending.item.id,
            row: {
              kind: "ario",
              item: pending.item,
              resolvedImageUrl: exists ? pending.candidateUrl : null,
            },
          },
        ],
        state: { ...state, pendingBaughmansPhotos: nextPending },
      };
    }

    // Phase 3: Ario grouped rank-window search (and rare unsorted-feed backfill)
    const arioSearch = parseArioSearchKey(page.key);

    if (arioSearch !== null) {
      const asOf = state.asOf ?? body.fetchedAt;
      const apiKey = state.arioPublishableKey ?? ARIO_PUBLISHABLE_KEY;

      const expectedSlugs =
        parseArioSearchRequestSlugs(page.body) ??
        (arioSearch.kind === "backfill" && arioSearch.slug !== undefined
          ? [arioSearch.slug]
          : activeArioSlugsForOffset(state.arioYards, arioSearch.offset));

      const parsed = parseArioGroupedPage(raw, expectedSlugs, arioSearch.offset);
      const nextArioYards = { ...state.arioYards };
      const nextPendingPhotos = { ...state.pendingBaughmansPhotos };
      const discoveredYards: YardDefinition[] = [];
      const cars: RawRowObservation<AutorecyclerRow>[] = [];
      const rejected: RejectedRowObservation[] = [];
      const guardFailures: YardGuardFailure[] = [];
      const nextPages: PageRequest[] = [];
      const backfillPages: PageRequest[] = [];

      const baughmansCode = state.arioYards[BAUGHMANS_SLUG]?.yard.code ?? "";

      const baughmansPriorPhotos =
        baughmansCode.length > 0
          ? priorPhotoByStock(ctx.priorRun, baughmansCode)
          : new Map<string, string>();

      for (const slug of expectedSlugs) {
        const cfg = ARIO_YARD_BY_SLUG.get(slug);
        const rt = nextArioYards[slug];
        const meta = parsed.metaBySlug.get(slug);
        const items = parsed.itemsBySlug.get(slug);

        if (cfg === undefined || rt === undefined || meta === undefined || items === undefined) {
          throw new Error(`Missing Ario runtime metadata for ${slug}.`);
        }

        if (rt.status === "quarantined") continue;

        if (rt.openingTotal !== null && rt.openingTotal !== meta.totalMatching) {
          const detail = `Ario ${slug} changed total_matching during enumeration (${rt.openingTotal} -> ${meta.totalMatching} at offset ${arioSearch.offset}).`;

          nextArioYards[slug] = { ...rt, status: "quarantined", quarantineDetail: detail };
          discoveredYards.push(rt.yard);
          guardFailures.push({
            yardCode: rt.yard.code,
            reason: "owner-or-config-changed",
            detail,
          });

          if (countQuarantinedArioYards(nextArioYards) > MAX_QUARANTINED_ARIO_YARDS) {
            throw new Error(
              `Ario quarantined yards exceed the 10% yard limit (${MAX_QUARANTINED_ARIO_YARDS} of ${ARIO_CUSTOMER_YARDS.length}).`,
            );
          }

          continue;
        }

        const openingTotal = rt.openingTotal ?? meta.totalMatching;
        let newestFreshMs = rt.newestFreshMs;
        let activeCount = rt.activeCount;
        let validItemCount = rt.validItemCount;
        let rejectedCount = rt.rejectedCount;
        let hasParseableDate = rt.hasParseableDate;
        const pageAcceptedItems: ArioItemRecord[] = [];
        const pageRejected: RejectedRowObservation[] = [];

        for (const item of items) {
          if (item.arioDateRemoved !== null && item.arioDateRemoved.length > 0) continue;

          if (arioSearch.kind === "group") {
            activeCount += 1;
            const iso = arioDateIso(item);

            if (iso !== null) {
              hasParseableDate = true;
            }
          }

          const check = evaluateArioItemValid(item, cfg);

          if (!check.valid) {
            if (arioSearch.kind === "group") rejectedCount += 1;
            const yearNum = Number(item.year);
            const rawVin = item.vin?.trim() || null;

            pageRejected.push({
              yardCode: rt.yard.code,
              vin: rawVin,
              reason: "invalid-ario-item",
              detail: "Ario item failed VIN or YMM validation.",
              context: {
                stockNumber: item.stock || null,
                partialVin: rawVin,
                year: Number.isInteger(yearNum) ? yearNum : null,
                make: item.arioMake || item.make || null,
                model: item.arioModel || item.model || null,
              },
            });
            continue;
          }

          if (arioSearch.kind === "group") {
            validItemCount += 1;
            const iso = arioDateIso(item);

            if (iso !== null) {
              const ms = Date.parse(iso);

              if (isFreshAutorecyclerDate(ms, asOf)) {
                newestFreshMs = newestFreshMs === null ? ms : Math.max(newestFreshMs, ms);
              }
            }
          }

          // Emit every valid item; the engine deduplicates exact canonical VINs cleanly.
          pageAcceptedItems.push(item);
        }

        const legacyNewest =
          cfg.legacyId !== undefined && cfg.legacyId !== null
            ? (state.legacyNewestByOrgId[cfg.legacyId] ?? null)
            : null;

        let nextStatus = rt.status;

        const shouldBeArio =
          nextStatus === "ario" ||
          selectAutorecyclerFeed(newestFreshMs, legacyNewest, asOf) === "ario";

        if (shouldBeArio) {
          if (nextStatus !== "ario") {
            nextStatus = "ario";
            discoveredYards.push(rt.yard);

            if (arioSearch.kind === "group" && arioSearch.offset > 0) {
              for (let off = 0; off < arioSearch.offset; off += ARIO_PER_YARD_LIMIT) {
                backfillPages.push(
                  buildArioSearchPageRequest({
                    key: `ario:backfill:${slug}:${off}`,
                    apiKey,
                    slugs: [slug],
                    offset: off,
                    yardCode: rt.yard.code,
                  }),
                );
              }
            }
          }

          const priorPhotos =
            slug === BAUGHMANS_SLUG ? baughmansPriorPhotos : new Map<string, string>();

          for (const item of pageAcceptedItems) {
            queueArioItemEmission({
              slug,
              item,
              yard: rt.yard,
              asOf,
              priorPhotos,
              cars,
              nextPages,
              pendingPhotos: nextPendingPhotos,
            });
          }

          rejected.push(...pageRejected);
        }

        const completed =
          rt.completed ||
          (arioSearch.kind === "group" && arioSearch.offset + ARIO_PER_YARD_LIMIT >= openingTotal);

        nextArioYards[slug] = {
          ...rt,
          openingTotal,
          newestFreshMs,
          activeCount,
          validItemCount,
          rejectedCount,
          hasParseableDate,
          status: nextStatus,
          completed,
        };
      }

      if (arioSearch.kind === "backfill") {
        return {
          cars,
          rejected: rejected.length > 0 ? rejected : undefined,
          discoveredYards: discoveredYards.length > 0 ? discoveredYards : undefined,
          yardGuardFailures: guardFailures.length > 0 ? guardFailures : undefined,
          next: nextPages.length > 0 ? nextPages : undefined,
          empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
          state: {
            ...state,
            arioYards: nextArioYards,
            pendingBaughmansPhotos: nextPendingPhotos,
          },
        };
      }

      const nextOffset = arioSearch.offset + ARIO_PER_YARD_LIMIT;
      const remainingSlugs = activeArioSlugsForOffset(nextArioYards, nextOffset);

      if (remainingSlugs.length > 0) {
        const queuedNext: PageRequest[] = [
          ...backfillPages,
          buildArioSearchPageRequest({
            key: `ario:search:${nextOffset}`,
            apiKey,
            slugs: remainingSlugs,
            offset: nextOffset,
          }),
          ...nextPages,
        ];

        return {
          cars,
          rejected: rejected.length > 0 ? rejected : undefined,
          discoveredYards: discoveredYards.length > 0 ? discoveredYards : undefined,
          yardGuardFailures: guardFailures.length > 0 ? guardFailures : undefined,
          next: queuedNext,
          empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
          state: {
            ...state,
            arioYards: nextArioYards,
            pendingBaughmansPhotos: nextPendingPhotos,
          },
        };
      }

      const finalized = finalizeArioSelection(
        {
          ...state,
          arioYards: nextArioYards,
          pendingBaughmansPhotos: nextPendingPhotos,
        },
        ctx.priorRun,
      );

      const allGuards = [...guardFailures, ...finalized.guardFailures];
      const allNext = [...backfillPages, ...nextPages, ...finalized.next];

      return {
        cars,
        rejected: rejected.length > 0 ? rejected : undefined,
        discoveredYards: [...discoveredYards, ...finalized.discoveredYards],
        yardGuardFailures: allGuards.length > 0 ? allGuards : undefined,
        next: allNext.length > 0 ? allNext : undefined,
        empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
        state: finalized.state,
      };
    }

    // Phase 4a: Bubble custom.website mget for active Bubble yards
    if (page.key.startsWith("bubble:website-mget:")) {
      const expectedWebIds: string[] = [];

      for (const orgId of state.activeBubbleOrgIds) {
        if (state.bubbleGeoByOrgId[orgId] === undefined) continue;

        if (orgId in state.bubbleWebsiteUrlByOrgId) continue;

        const webId = state.bubbleWebsiteRefByOrgId[orgId];

        if (webId !== undefined && !expectedWebIds.includes(webId)) {
          expectedWebIds.push(webId);
        }
      }

      const urlsByWebId = parseBubbleWebsiteMget(raw, expectedWebIds);
      const nextWebsiteUrls = { ...state.bubbleWebsiteUrlByOrgId };

      for (const orgId of state.activeBubbleOrgIds) {
        const webId = state.bubbleWebsiteRefByOrgId[orgId];

        if (webId !== undefined && urlsByWebId.has(webId)) {
          nextWebsiteUrls[orgId] = urlsByWebId.get(webId) ?? null;
        }
      }

      const step = startBubblePhaseOrMetadata({
        ...state,
        bubbleWebsiteUrlByOrgId: nextWebsiteUrls,
      });

      return {
        discoveredYards: step.discoveredYards.length > 0 ? step.discoveredYards : undefined,
        next: step.next,
        state: step.state,
      };
    }

    // Phase 4b: Fallback org geo via custom.website msearch
    if (page.key.startsWith("bubble:geo-website:")) {
      const orgLookup = page.key.slice("bubble:geo-website:".length);
      const orgId = extractOrgRecordId(orgLookup);

      if (orgId === null) {
        throw new Error(`Invalid Bubble website geo fallback key "${page.key}".`);
      }

      const resolvedGeo = parseBubbleWebsiteGeoSearch(raw, orgLookup);

      if (resolvedGeo !== null) {
        const step = startBubblePhaseOrMetadata({
          ...state,
          bubbleGeoByOrgId: { ...state.bubbleGeoByOrgId, [orgId]: resolvedGeo },
          pendingGeoFallbackOrgIds: state.pendingGeoFallbackOrgIds.filter((id) => id !== orgId),
        });

        return {
          discoveredYards: step.discoveredYards.length > 0 ? step.discoveredYards : undefined,
          next: step.next,
          state: step.state,
        };
      }

      const invSeed = state.legacyInvSeedByOrgId[orgId];

      if (invSeed !== undefined) {
        return {
          next: [buildBubbleDetailsInitRequest(orgLookup, invSeed)],
          state,
        };
      }

      const step = startBubblePhaseOrMetadata({
        ...state,
        orgDecisionByOrgId: { ...state.orgDecisionByOrgId, [orgId]: "unresolved" },
        activeBubbleOrgIds: state.activeBubbleOrgIds.filter((id) => id !== orgId),
        pendingGeoFallbackOrgIds: state.pendingGeoFallbackOrgIds.filter((id) => id !== orgId),
      });

      return {
        discoveredYards: step.discoveredYards.length > 0 ? step.discoveredYards : undefined,
        next: step.next,
        state: step.state,
      };
    }

    // Phase 4c: Fallback org geo via details init/data
    if (page.key.startsWith("bubble:geo-init:")) {
      const orgLookup = page.key.slice("bubble:geo-init:".length);
      const orgId = extractOrgRecordId(orgLookup);

      if (orgId === null) {
        throw new Error(`Invalid Bubble details init/data fallback key "${page.key}".`);
      }

      const resolvedGeo = parseBubbleDetailsInitData(raw, orgLookup);

      const nextState: AutorecyclerState =
        resolvedGeo !== null
          ? {
              ...state,
              bubbleGeoByOrgId: { ...state.bubbleGeoByOrgId, [orgId]: resolvedGeo },
              pendingGeoFallbackOrgIds: state.pendingGeoFallbackOrgIds.filter((id) => id !== orgId),
            }
          : {
              ...state,
              orgDecisionByOrgId: { ...state.orgDecisionByOrgId, [orgId]: "unresolved" },
              activeBubbleOrgIds: state.activeBubbleOrgIds.filter((id) => id !== orgId),
              pendingGeoFallbackOrgIds: state.pendingGeoFallbackOrgIds.filter((id) => id !== orgId),
            };

      const step = startBubblePhaseOrMetadata(nextState);

      return {
        discoveredYards: step.discoveredYards.length > 0 ? step.discoveredYards : undefined,
        next: step.next,
        state: step.state,
      };
    }

    // Phase 4d: Bubble global inventory pagination
    if (page.key.startsWith("bubble:global:")) {
      const match = /^bubble:global:\d+:(.+)$/u.exec(page.key);
      const token = match?.[1] ?? "start";
      const beforeId = token === "start" ? null : token;

      const postArio = evaluatePostArioGuards(state, ctx.seenCountByYard);
      const workingState = postArio.state;

      if (workingState.bubbleGlobalPages >= AUTORECYCLER_MAX_PAGES) {
        throw new Error(`Bubble global crawl exceeded ${AUTORECYCLER_MAX_PAGES} pages.`);
      }

      const parsed = parseBubbleInventoryPage(raw, beforeId);
      const activeOrgIds = new Set(workingState.activeBubbleOrgIds);
      const nextDateEvidence = { ...workingState.legacyDateEvidence };
      const cars: RawRowObservation<AutorecyclerRow>[] = [];
      const rejected: RejectedRowObservation[] = [];

      for (const hit of parsed.hits) {
        const src = hit.source;

        if (src === null) continue;

        const orgLookup = src.organization_custom_organization?.trim() ?? "";
        const orgId = extractOrgRecordId(orgLookup);

        if (
          orgLookup.length > 0 &&
          orgId !== null &&
          workingState.orgDecisionByOrgId[orgId] !== "direct-provider"
        ) {
          const addedDate = src.added_date_date;

          const hasValidDate =
            addedDate !== null &&
            Number.isFinite(addedDate) &&
            Number.isFinite(new Date(addedDate).getTime());

          nextDateEvidence[orgLookup] = nextDateEvidence[orgLookup] === true || hasValidDate;
        }

        if (isVinlessBubbleCatalogRecord(src)) continue;

        if (orgId === null || !activeOrgIds.has(orgId)) continue;

        const geo = workingState.bubbleGeoByOrgId[orgId];

        if (geo === undefined) continue;

        const rawVin = src.vin_text?.trim() ?? "";
        const parsedName = parseAutorecyclerNameText(src.name_text, src.vehicle_year_number);
        const identityYear = parsedName?.year ?? src.vehicle_year_number;

        const vin =
          rawVin.length > 0
            ? inventoryVin(
                rawVin,
                identityYear !== null && Number.isFinite(identityYear) ? String(identityYear) : "",
              )
            : null;

        if (vin === null) {
          const stock = src.stock_number_text?.trim() || null;

          rejected.push({
            yardCode: geo.orgLookup,
            vin: null,
            reason: "invalid-bubble-vin",
            detail: "Bubble listing has invalid or missing VIN.",
            context: {
              stockNumber: stock,
              partialVin: rawVin || null,
              year: parsedName?.year ?? null,
              make: parsedName?.make ?? null,
              model: parsedName?.model || null,
            },
          });
          continue;
        }

        cars.push({
          yardCode: geo.orgLookup,
          identityKey: hit.id,
          row: { kind: "bubble", source: src },
        });
      }

      const nextState: AutorecyclerState = {
        ...workingState,
        bubbleGlobalPages: workingState.bubbleGlobalPages + 1,
        legacyDateEvidence: nextDateEvidence,
      };

      if (parsed.lastId !== null) {
        return {
          cars,
          rejected: rejected.length > 0 ? rejected : undefined,
          yardGuardFailures: postArio.guardFailures.length > 0 ? postArio.guardFailures : undefined,
          empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
          next: [buildBubbleGlobalPageRequest(parsed.lastId, nextState.bubbleGlobalPages)],
          state: nextState,
        };
      }

      const undated = Object.entries(nextDateEvidence)
        .filter(([, ok]) => !ok)
        .map(([org]) => org);

      if (undated.length > 0) {
        const maximum = Math.floor(
          Object.keys(nextDateEvidence).length * ARIO_REJECTION_RATIO_LIMIT,
        );

        const activeLookupSet = new Set(
          workingState.activeBubbleOrgIds.map((id) => `${AUTORECYCLER_LOOKUP_PREFIX}${id}`),
        );

        if (undated.length > maximum || undated.some((org) => activeLookupSet.has(org))) {
          throw new Error(
            `AutoRecycler legacy yards ${undated.join(", ")} have listings without parseable addition dates (exceeds 10% limit ${maximum} or includes an emitting yard).`,
          );
        }
      }

      const finalGuardFailures: YardGuardFailure[] = [...postArio.guardFailures];

      for (const orgId of workingState.activeBubbleOrgIds) {
        const geo = workingState.bubbleGeoByOrgId[orgId];

        if (geo === undefined) continue;

        const seenCount =
          (ctx.seenCountByYard?.get(geo.orgLookup) ?? 0) +
          cars.filter((c) => c.yardCode === geo.orgLookup).length;

        if (seenCount === 0) {
          finalGuardFailures.push({
            yardCode: geo.orgLookup,
            reason: "below-minimum-floor",
            detail: `Active Bubble yard ${geo.orgLookup} had fresh listings during discovery but produced 0 vehicles during the Bubble global crawl; holding yard.`,
          });
        }
      }

      // Undated non-emitting Bubble yards within the 10% cap are intentionally excluded
      // from discoveredYards (never emitting an unknown-yard guardFailure that would
      // wildcard-hold active yards); any prior-run idle yard is preserved by finalization.
      return {
        cars,
        rejected: rejected.length > 0 ? rejected : undefined,
        yardGuardFailures: finalGuardFailures.length > 0 ? finalGuardFailures : undefined,
        empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
        state: nextState,
      };
    }

    throw new Error(`Unexpected AutoRecycler page key "${page.key}".`);
  },

  onPageFailure: (page, error, ctx) => {
    if (
      (page.key === "ario:home" || page.key === "ario:bundle") &&
      (error.challenge === true || error.status === 403 || error.status === 503)
    ) {
      return {
        next: [buildArioDirectoryRequest(ARIO_PUBLISHABLE_KEY)],
        state: { ...ctx.state, arioPublishableKey: ARIO_PUBLISHABLE_KEY },
      };
    }

    return null;
  },

  toVehicle: (row, yard) => {
    if (row.kind === "bubble") {
      return transformBubbleHitToVehicle(row.source, yard);
    }

    const config = ARIO_YARD_BY_CODE.get(yard.code);

    if (config === undefined) {
      return VehicleResult.rejected(`Unknown Ario yard code "${yard.code}".`);
    }

    return transformArioItemToVehicle(row.item, yard, config, row.resolvedImageUrl);
  },
};
